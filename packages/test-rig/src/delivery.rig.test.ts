import { Database, SQLiteError } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planAnswerSchema, runRecordSchema } from '@handspike/api/requests.js';
import { hubCredentials } from '@handspike/hub/src/database/hub-credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { rigBuilds } from '@handspike/hub/src/ssh/rig.js';
import type { RigBuilds } from '@handspike/hub/src/ssh/rig.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

import { status as rigStatus } from './index.js';
import type { Machine, Rig } from './index.js';
import {
  compile,
  gatewayOf,
  guestOf,
  hubMain,
  hubServing,
  relayTo,
  runOnMac,
  shellWord,
} from './shipped.js';
import type { CommandResult, Guest, GuestProgram, OnEnd } from './shipped.js';

// Delivery over the Agent connection (ADR-0054) on the rig's disposable machines, with the shipped
// programs, as pairing.rig.test.ts runs them: the Hub's `serve` and its own commands on the Mac,
// from the checkout, over a scratch database and a scratch Fleet configuration checkout, reached by
// the guest through the relay on the Mac, which can cut its connections; the Agent and the CLI,
// compiled for the guest, run there as the rig's account, in one folder of its home with its own
// HOME. The Node is paired by approval, never adopted, so the Hub holds no SSH route to it and never
// learns an address for its Agent, whose listener serves health on the guest's loopback only. No
// test reaches that listener. The Agent checks in every 15 minutes, so nothing below can succeed by
// waiting for a scheduled check-in: every change reaches the guest over the Agent connection.
//
// The tests of a machine run in order, each from where the one before left it.

const runs = process.env.HANDSPIKE_RIG === '1';
const minute = 60 * 1000;
vi.setConfig({ hookTimeout: 15 * minute, testTimeout: 10 * minute });

/** The Agent's check-in interval, in seconds, on its command line and in its file. */
const checkInSeconds = 900;
/** The bound every wait below keeps under, well before a scheduled check-in. */
const wellBeforeCheckIn = 3 * minute;
const node = nodeIdentitySchema.parse('node-a');
/** The file the Fleet configuration declares for the Node, relative to its home. */
const declaredPath = '.handspike-delivery-proof';
const fileOperation = `files.file:~/${declaredPath}`;
/** The folder on the guest, under the account's home. */
const guestFolder = 'handspike-delivery';

/** The version after the checkout's, and one two minors past that, outside its window. */
const nextVersion = '0.0.1';
const farVersion = '0.3.0';

const applyResultSchema = z.object({
  digest: z.string().optional(),
  outcome: z.string(),
  run: runRecordSchema.optional(),
});
const listedSchema = z.array(
  z.looseObject({ lastReportAt: z.string().nullish(), node: z.string(), state: z.string() }),
);
const inventorySchema = z.object({ receivedAt: z.string(), sequence: z.number() });

/** Polls `read` until `holds`, failing after `timeoutMs` with the last value read. */
async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  holds: (value: T) => boolean,
  timeoutMs = wellBeforeCheckIn,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling until the deadline.
    const value = await read();
    if (holds(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${what}; last seen: ${JSON.stringify(value)}`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling until the deadline.
    await Bun.sleep(250);
  }
}

/** Reads stdout as JSON with `schema`, failing with everything the command printed. */
function parsed<T>(schema: z.ZodType<T>, ran: CommandResult): T {
  try {
    return schema.parse(JSON.parse(ran.stdout));
  } catch (error) {
    throw new Error(
      `Could not read the output (exit ${String(ran.code)}): ${String(error)}\nstdout: ${ran.stdout}\nstderr: ${ran.stderr}`,
      { cause: error },
    );
  }
}

/** Writes the Fleet configuration checkout: the Node's file, and the file it declares. */
function writeFleet(checkout: string, machine: Machine, text: string) {
  const files: Record<string, string> = {
    [`fleet/hosts/${node}.yaml`]: [
      `name: ${node}`,
      `os: ${machine.kind === 'linux' ? 'debian' : 'darwin'}`,
      `checkInInterval: ${String(checkInSeconds)}`,
      'grants: [apply]',
      '',
    ].join('\n'),
    [`layers/base/files/${declaredPath}`]: text,
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), contents);
  }
}

/** Says how long a step took, for the report of a run, and answers it. */
function said(kind: string, what: string, ms: number): number {
  console.info(`[delivery ${kind}] ${what}: ${String(ms)} ms`);
  return ms;
}

/** Says how long it is since `since`, as `said` does. */
const measured = (kind: string, what: string, since: number): number =>
  said(kind, what, Date.now() - since);

// The Agent's service on the guest, as a service manager runs it: started again after every exit,
// which is how an update call's restart takes effect, until TERM stops the script and the Agent
// with it. It writes the Agent's process ID to agent.pid, so a test can signal the Agent alone.
const supervisor = (machineKind: string) => `#!/bin/sh
child=
stop() {
  if [ -n "$child" ]; then kill -CONT "$child" 2>/dev/null; kill -TERM "$child" 2>/dev/null; wait "$child"; fi
  exit 143
}
trap stop TERM INT
while :; do
  HOME="$PWD/home-a" ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state-a" --check-in-interval ${String(checkInSeconds)} &
  child=$!
  echo "$child" > agent.pid
  wait "$child"
  echo "the Agent on ${machineKind} exited $?" >&2
  sleep 1
done
`;

/** The run and operation entries of the Agent's log, read from a copy of its database. */
type AgentEntry = { sequence: number; kind: string; payload: Record<string, unknown> };

for (const kind of ['linux', 'macos'] as const) {
  describe.runIf(runs)(`delivery over the Agent connection on the ${kind} guest`, () => {
    let rig: Rig;
    let machine: Machine;
    let scratch = '';
    let database = '';
    let checkout = '';
    let guest: Guest;
    let agent: GuestProgram | undefined;
    let hub: Awaited<ReturnType<ReturnType<typeof hubServing>['start']>>;
    let serving: ReturnType<typeof hubServing>;
    let relay: Awaited<ReturnType<typeof relayTo>>;
    // The Hub's program as the command line runs it: the checkout's, then the compiled builds.
    let hubProgram: readonly string[] = ['bun', hubMain];
    let next: RigBuilds | undefined;
    let far: RigBuilds | undefined;
    const ends: (() => Promise<void> | void)[] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    const outputs: string[] = [];
    let changes = 0;

    // One of the Hub's own commands, as an operator runs it on the Hub's machine.
    const hubCommand = async (argv: readonly string[], stdin?: string) => {
      const ran = await runOnMac([...hubProgram, ...argv, '--database', database], stdin);
      outputs.push(ran.stdout, ran.stderr);
      return ran;
    };
    const fromHub = <T>(read: (opened: Database) => T): T => {
      const opened = openDatabase(database);
      try {
        return read(opened);
      } finally {
        opened.close();
      }
    };
    const listed = async () => {
      const ran = await hubCommand(['node', 'list', '--fleet', checkout]);
      return parsed(listedSchema, ran).find((row) => row.node === node);
    };
    const untilListed = async (state: string, timeoutMs?: number) =>
      until(`node list shows ${node} ${state}`, listed, (row) => row?.state === state, timeoutMs);
    const connections = () =>
      fromHub((opened) =>
        opened
          .query<{ connection: string; ready: number; closed: number }, []>(
            `SELECT connection, ready_at IS NOT NULL AS ready, closed_at IS NOT NULL AS closed
             FROM agent_connection WHERE node = '${node}' ORDER BY opened`,
          )
          .all(),
      );
    const behind = () =>
      fromHub(
        (opened) =>
          opened
            .query<{ reason: string }, []>(`SELECT reason FROM node_behind WHERE node = '${node}'`)
            .get()?.reason,
      );
    const hubRuns = () =>
      fromHub((opened) =>
        opened
          .query<{ identity: string; outcome: string; ended: number }, []>(
            `SELECT identity, outcome, ended_at IS NOT NULL AS ended FROM run
             WHERE node = '${node}' ORDER BY recorded`,
          )
          .all(),
      );
    const hubOperations = (run: string) =>
      fromHub((opened) =>
        opened
          .query<{ operation: string; status: string }, [string]>(
            'SELECT operation, status FROM run_operation WHERE run = ? ORDER BY position',
          )
          .all(run),
      );

    /** When the Hub last recorded the end of a run of the Node. */
    const lastEnded = () =>
      fromHub(
        (opened) =>
          opened
            .query<{ endedAt: string }, []>(
              `SELECT MAX(ended_at) AS endedAt FROM run WHERE node = '${node}'`,
            )
            .get()?.endedAt ?? '',
      );
    /** The declared file's text on the guest, in the Agent's home, or null when it is not there. */
    const declaredFile = async (): Promise<string | null> => {
      const bytes = await guest.bytes(`home-a/${declaredPath}`);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    };

    /** Writes a new text for the declared file into the checkout, and answers it. */
    const change = (): string => {
      changes += 1;
      const text = `change ${String(changes)} on ${kind}\n`;
      writeFleet(checkout, machine, text);
      return text;
    };

    /** The Agent's log entries of runs and operations, from a copy of its database. */
    let copies = 0;
    const agentEntries = async (): Promise<AgentEntry[]> =>
      until(
        "a whole copy of the Agent's log",
        async () => {
          copies += 1;
          const folder = join(scratch, `agent-log-${String(copies)}`);
          mkdirSync(folder);
          try {
            for (const suffix of ['', '-wal']) {
              // oxlint-disable-next-line eslint/no-await-in-loop -- the database before its log.
              const bytes = await guest.bytes(`state-a/log/agent.db${suffix}`);
              if (bytes !== null) {
                writeFileSync(join(folder, `agent.db${suffix}`), bytes);
              }
            }
            const copy = new Database(join(folder, 'agent.db'));
            try {
              return copy
                .query<{ sequence: number; kind: string; payload: string }, []>(
                  `SELECT sequence, kind, payload FROM log_entry
                   WHERE kind IN ('run', 'operation') ORDER BY sequence`,
                )
                .all()
                .map(({ kind: entryKind, payload, sequence }) => ({
                  kind: entryKind,
                  payload: JSON.parse(payload) as Record<string, unknown>,
                  sequence,
                }));
            } finally {
              copy.close();
            }
          } catch (error) {
            if (error instanceof SQLiteError) {
              return undefined;
            }
            throw error;
          } finally {
            rmSync(folder, { force: true, recursive: true });
          }
        },
        (entries): entries is AgentEntry[] => entries !== undefined,
        30_000,
      ) as Promise<AgentEntry[]>;

    const startAgent = (): GuestProgram => {
      const started = guest.leave('exec ./supervise.sh');
      agent = started;
      return started;
    };
    const signalAgent = async (signal: 'STOP' | 'CONT' | 'TERM') => {
      const sent = await guest.run(`kill -${signal} "$(cat agent.pid)"`);
      expect(sent.code, sent.stderr).toBe(0);
    };

    /** `node apply --yes`, timed, with its result. */
    const nodeApply = async () => {
      const startedAt = Date.now();
      const ran = await hubCommand(['node', 'apply', node, '--yes']);
      return { ms: Date.now() - startedAt, ran, result: parsed(applyResultSchema, ran) };
    };
    /** Applies the current checkout from the Mac and checks the run completed every operation. */
    const appliedFromHub = async (text: string) => {
      const { ms, ran, result } = await nodeApply();
      expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
      expect(result.outcome).toBe('ended');
      expect(result.run?.operations.map(({ id }) => id)).toContain(fileOperation);
      expect(result.run?.operations.every(({ status }) => status === 'completed')).toBe(true);
      expect(await declaredFile()).toBe(text);
      return ms;
    };

    beforeAll(async () => {
      const found = await rigStatus({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const ofKind = found?.machines.find((each) => each.kind === kind);
      if (found === null || ofKind === undefined) {
        throw new Error(`Start the rig's ${kind} test machine from the repository root.`);
      }
      rig = found;
      machine = ofKind;
      mkdirSync(scratchRoot, { recursive: true });
      // A short name: the Hub's local socket sits under it, and a Unix socket's path is short.
      scratch = mkdtempSync(join(scratchRoot, `dlv-${kind}-`));
      database = join(scratch, 'hub', 'hub.db');
      checkout = join(scratch, 'fleet');
      const address = gatewayOf(machine);
      serving = hubServing(database, address, onEnd);
      writeFleet(checkout, machine, 'not applied yet\n');
      hub = await serving.start(hubProgram, ['--fleet', checkout]);
      relay = await relayTo(address, serving.port, onEnd);

      guest = guestOf(machine, rig.knownHostsFile, guestFolder, onEnd);
      expect((await guest.reset()).code).toBe(0);
      const builds = join(scratch, 'builds');
      mkdirSync(builds);
      for (const [program, file] of [
        ['agent', 'handspike-agent'],
        ['cli', 'handspike'],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one build and copy at a time.
        const built = await compile(program, machine, builds);
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
        const copied = await guest.run(
          `umask 077; cat > ${file} && chmod 700 ${file}`,
          Bun.file(built),
        );
        expect(copied.code, copied.stderr).toBe(0);
      }
      const placed = await guest.run(
        'umask 077; cat > supervise.sh && chmod 700 supervise.sh && mkdir home-a',
        new Blob([supervisor(kind)]),
      );
      expect(placed.code, placed.stderr).toBe(0);

      // Pairing by approval, as pairing.rig.test.ts proves it: the Hub learns no address.
      const pair = (extra: string) =>
        guest.run(
          `HOME="$PWD/home-a" ./handspike-agent pair --hub ${shellWord(relay.origin)} --node ${node} --state "$PWD/state-a"${extra}`,
        );
      const asked = await pair(' --no-wait');
      expect(asked.code, asked.stderr).toBe(0);
      const { code } = z.object({ code: z.string() }).parse(JSON.parse(asked.stdout));
      const approved = await hubCommand(['node', 'approve', node, '--code', code]);
      expect(approved.code, approved.stderr).toBe(0);
      const finished = await pair('');
      expect(finished.code, finished.stderr).toBe(0);
    });

    afterAll(async () => {
      try {
        // The Agent first, then the Hub, the relay, and the rest, each whatever happened.
        for (const stop of ends.toReversed()) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time, in order.
            await stop();
          } catch {
            // Already stopped.
          }
        }
        if (guest !== undefined) {
          await guest.remove();
        }
      } finally {
        next?.remove();
        far?.remove();
        if (scratch !== '') {
          rmSync(scratch, { force: true, recursive: true });
        }
      }
    });

    test('work is taken before the next scheduled check', async () => {
      startAgent();
      await untilListed('ready');
      expect((await listed())?.lastReportAt).toBeTruthy();
      const text = change();
      const ms = await appliedFromHub(text);
      said(kind, 'node apply, run ended', ms);
      expect(ms).toBeLessThan(15_000);
      expect(await listed()).toMatchObject({ state: 'ready' });

      // The Hub keeps no address for the Agent: no column could hold one, no SSH route names the
      // Node, and neither the database nor the Hub's output names the guest's address.
      const columns = fromHub((opened) =>
        opened
          .query<{ name: string }, []>(
            `SELECT p.name AS name FROM sqlite_master AS m, pragma_table_info(m.name) AS p
             WHERE m.type = 'table'`,
          )
          .all()
          .map((row) => row.name),
      );
      expect(columns.filter((name) => /agent_(origin|url|address)/u.test(name))).toEqual([]);
      expect(
        fromHub((opened) => opened.query(`SELECT * FROM ssh_route WHERE node = '${node}'`).all()),
      ).toEqual([]);
      expect(scanFolder(join(scratch, 'hub'), machine.address).holding).toEqual([]);
      expect(textsHolding([...outputs, hub.output()], machine.address)).toEqual([]);
    });

    test('the CLI and the Hub agree on the plan', async () => {
      const text = change();
      const cliPlan = await guest.run('HOME="$PWD/home-a" ./handspike plan --format json');
      const plan = parsed(planAnswerSchema, cliPlan);
      if (plan.outcome !== 'planned') {
        throw new Error(`The CLI's plan was refused: ${cliPlan.stdout}`);
      }
      // `node apply` shows the serving Hub's plan, and with a digest it did not plan, pushes
      // nothing and answers the digest it planned: the CLI's.
      const shown = await hubCommand(['node', 'apply', node, '--digest', '0'.repeat(64), '--yes']);
      expect(shown.code, shown.stderr).toBe(75);
      expect(parsed(applyResultSchema, shown)).toMatchObject({
        digest: plan.digest,
        outcome: 'plan-changed',
      });
      expect(shown.stderr).toContain('change(s) to apply');
      expect(await declaredFile()).not.toBe(text);

      const applied = await guest.run('HOME="$PWD/home-a" ./handspike apply --yes --format json');
      expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
      expect(await declaredFile()).toBe(text);
    });

    test('status and inventory travel over the connection', async () => {
      const shown = async () => {
        const ran = await hubCommand(['node', 'inventory', node]);
        return ran.code === 0 ? parsed(inventorySchema, ran) : undefined;
      };
      const before = await shown();
      const startedAt = Date.now();
      const refreshed = await hubCommand(['node', 'inventory', node, '--refresh']);
      measured(kind, 'node inventory --refresh', startedAt);
      expect(refreshed.code, refreshed.stderr).toBe(0);
      const after = parsed(inventorySchema, refreshed);
      if (before !== undefined) {
        expect(after.sequence).toBeGreaterThan(before.sequence);
        expect(Date.parse(after.receivedAt)).toBeGreaterThan(Date.parse(before.receivedAt));
      }
      const again = parsed(
        inventorySchema,
        await hubCommand(['node', 'inventory', node, '--refresh']),
      );
      expect(again.sequence).toBeGreaterThan(after.sequence);
      expect(await listed()).toMatchObject({ state: 'ready' });
    });

    test(
      'a change made while the Node is away converges when it returns',
      async () => {
        // ADR-0031: after any run of the Node ends, the Hub pushes what is owed only at a report it
        // hears at least half the Node's check-in interval after that end. The run of the test
        // before ended moments ago, so a Node that returns at once is left behind, and one that
        // returns after that half interval is pushed the change at the report its return makes,
        // with no further command and before its next scheduled check-in.
        const awayAndBack = async (awayUntil: number) => {
          relay.hold(true);
          try {
            await until('the Hub sees the connection closed', connections, (rows) =>
              rows.every(({ closed }) => closed === 1),
            );
            const text = change();
            const { ran, result } = await nodeApply();
            expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(75);
            expect(result.outcome).toBe('not-pushed');
            expect(behind()).toBe('unreached');
            expect(await declaredFile()).not.toBe(text);
            await Bun.sleep(Math.max(0, awayUntil - Date.now()));
          } finally {
            relay.hold(false);
          }
          return Date.now();
        };

        // Back within the half interval: the report its return makes pushes nothing.
        const early = await awayAndBack(Date.now());
        const reported = await until(
          'the Agent reports after it returns',
          async () => Date.parse((await listed())?.lastReportAt ?? ''),
          (at) => at >= early,
          60_000,
        );
        expect(reported).toBeGreaterThanOrEqual(early);
        await Bun.sleep(5000);
        expect(behind()).toBe('incomplete');
        expect(await declaredFile()).not.toContain(`change ${String(changes)} `);

        // Away past the half interval: the change follows its return within moments.
        const halfInterval = Date.parse(lastEnded()) + (checkInSeconds * 1000) / 2;
        const returnedAt = await awayAndBack(halfInterval + 1000);
        const text = `change ${String(changes)} on ${kind}\n`;
        await until('the change reaches the guest', declaredFile, (seen) => seen === text);
        const ms = measured(kind, 'convergence after the connection returned', returnedAt);
        expect(ms).toBeLessThan(wellBeforeCheckIn);
        await until('the Hub clears the Node', behind, (reason) => reason === undefined, 60_000);
      },
      15 * minute,
    );

    test('a Hub restart', async () => {
      expect(await hub.stop()).toBe(143);
      const startedAt = Date.now();
      hub = await serving.start(hubProgram, ['--fleet', checkout]);
      await untilListed('ready');
      measured(kind, 'Agent connection ready after the Hub restart', startedAt);
      said(kind, 'node apply after the Hub restart', await appliedFromHub(change()));
    });

    test('an Agent restart', async () => {
      const before = connections().length;
      expect(await agent?.stop()).toBe(143);
      // The Hub records what the restart ended: the connection, closed, and the Node no longer
      // ready.
      await until('the Hub records the connection closed', connections, (rows) =>
        rows.every(({ closed }) => closed === 1),
      );
      await untilListed('reported', 30_000);
      const startedAt = Date.now();
      startAgent();
      await until('the Agent connects again', connections, (rows) => rows.length > before);
      await untilListed('ready');
      measured(kind, 'Agent connection ready after the Agent restart', startedAt);
      await appliedFromHub(change());
    });

    test('a missed acknowledgment', async () => {
      // The Agent is stopped with SIGSTOP before the run call: its kernel still takes the call's
      // bytes into the socket's buffer, so the call reaches the Agent's machine, and no answer can
      // come back. The Hub waits 30 seconds, or less when its 15-second check finds no reply to its
      // probe, gives up, and closes the connection. The Agent is continued once node apply has
      // ended: it then reads the buffered call before, or after, it finds the connection gone. In
      // the first case it accepts and works the run, which the Hub learns from the report that
      // follows the next connection; in the second it never saw the call, and the Hub withdraws the
      // run there. Either way the Hub finishes the apply of the Node it holds as behind.
      const runsBefore = hubRuns().length;
      const text = change();
      await signalAgent('STOP');
      let ended: Awaited<ReturnType<typeof nodeApply>>;
      try {
        ended = await nodeApply();
      } finally {
        await signalAgent('CONT');
      }
      expect(ended.ran.code, `${ended.ran.stdout}\n${ended.ran.stderr}`).toBe(75);
      expect(ended.result.outcome).toBe('not-pushed');
      const [missed] = hubRuns().slice(runsBefore);
      if (missed === undefined) {
        throw new Error('The Hub recorded no run for the apply.');
      }
      expect(missed.outcome).toBe('unanswered');

      // The Hub finishes the apply: the missed run settles, and the Node is no longer behind.
      const settled = await until(
        'the missed run settles',
        () => hubRuns().find((run) => run.identity === missed.identity),
        (run) => run?.outcome === 'withdrawn' || (run?.outcome === 'accepted' && run.ended === 1),
      );
      await until('the Hub clears the Node', behind, (reason) => reason === undefined);
      console.info(`[delivery ${kind}] the missed run ended ${String(settled?.outcome)}`);
      expect(await declaredFile()).toBe(text);

      const entries = await agentEntries();
      const ofRun = (run: string) => entries.filter((entry) => entry.payload.run === run);
      const accepted = ofRun(missed.identity).filter(
        (entry) => entry.kind === 'run' && entry.payload.event === 'accepted',
      );
      expect(accepted.length).toBeLessThanOrEqual(1);
      const carriedOut = (run: string) =>
        ofRun(run).filter(
          (entry) => entry.kind === 'operation' && entry.payload.status === 'completed',
        );
      if (settled?.outcome === 'accepted') {
        // Accepted and ended: each operation completed exactly once.
        expect(accepted).toHaveLength(1);
        const operations = hubOperations(missed.identity);
        expect(operations.every(({ status }) => status === 'completed')).toBe(true);
        expect(
          carriedOut(missed.identity)
            .map((entry) => String(entry.payload.operation))
            .toSorted((a, b) => a.localeCompare(b)),
        ).toEqual(
          operations.map(({ operation }) => operation).toSorted((a, b) => a.localeCompare(b)),
        );
      } else {
        // Withdrawn: nothing carried out under it, and every operation skipped.
        expect(accepted).toHaveLength(0);
        expect(carriedOut(missed.identity)).toEqual([]);
        expect(hubOperations(missed.identity).every(({ status }) => status === 'skipped')).toBe(
          true,
        );
      }
      // No operation is carried out twice: the file's operation completed once among the runs
      // since the change, on the Agent and on the Hub.
      const since = hubRuns()
        .slice(runsBefore)
        .map((run) => run.identity);
      const fileCompletions = since.flatMap((run) =>
        carriedOut(run).filter((entry) => entry.payload.operation === fileOperation),
      );
      expect(fileCompletions).toHaveLength(1);
      expect(
        since.flatMap((run) =>
          hubOperations(run).filter(
            ({ operation, status }) => operation === fileOperation && status === 'completed',
          ),
        ),
      ).toHaveLength(1);
      for (const run of since) {
        const ids = carriedOut(run).map((entry) => String(entry.payload.operation));
        expect(new Set(ids).size).toBe(ids.length);
      }
    });

    test('an update with no SSH', async () => {
      const target = machine.kind === 'linux' ? 'linux-arm64' : 'darwin-arm64';
      /** Restarts the Hub as `builds`' compiled Hub, and waits until the Node is at its version. */
      const updatedTo = async (builds: RigBuilds) => {
        const [binary] = await Promise.all([
          builds.build('darwin-arm64', 'hub'),
          builds.build(target, 'agent'),
          builds.build(target, 'cli'),
        ]);
        expect(await hub.stop()).toBe(143);
        hubProgram = [binary];
        const startedAt = Date.now();
        hub = await serving.start(hubProgram, ['--fleet', checkout, '--builds', builds.folder()]);
        await until(
          `the Hub brings ${node} to ${builds.version}`,
          () =>
            fromHub(
              (opened) =>
                opened
                  .query<{ state: string; version: string }, []>(
                    `SELECT state, version FROM node_update WHERE node = '${node}'`,
                  )
                  .get() ?? undefined,
            ),
          (seen) => seen?.state === 'current' && seen.version === builds.version,
        );
        measured(kind, `update to ${builds.version}`, startedAt);
        const attempts = fromHub((opened) =>
          opened
            .query<{ step: number; outcome: string | null }, [string]>(
              `SELECT step, outcome FROM update_attempt WHERE node = '${node}' AND version = ? ORDER BY started_at`,
            )
            .all(builds.version),
        );
        expect(attempts.map(({ step, outcome }) => [step, outcome])).toEqual([[1, 'succeeded']]);
        // The binaries on the guest are the Hub's builds.
        for (const [file, program] of [
          ['handspike-agent', 'agent'],
          ['handspike', 'cli'],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one file at a time.
          const onGuest = await guest.bytes(file);
          // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
          const built = await Bun.file(await builds.build(target, program)).bytes();
          expect(onGuest && Bun.hash(onGuest)).toBe(Bun.hash(built));
        }
        await untilListed('ready');
        await appliedFromHub(change());
      };
      next = rigBuilds(nextVersion);
      await updatedTo(next);
      // From an Agent two minors behind the Hub, outside its window: its reports are refused, but
      // its connection is taken, and the update call brings it to the Hub's version.
      far = rigBuilds(farVersion);
      await updatedTo(far);
    });

    test('no credential is held in the clear', async () => {
      const credentials = z
        .object({ agent_credential: z.string() })
        .parse(JSON.parse((await guest.run('cat state-a/credentials.json')).stdout));
      const hubCredential = fromHub((opened) => hubCredentials(opened).get(node)) ?? '';
      expect(credentials.agent_credential).toMatch(/^hs_agent_/u);
      expect(hubCredential).toMatch(/^hs_hub_/u);
      await agent?.stop();
      await hub.stop();
      const agentLog = join(scratch, 'agent-state');
      mkdirSync(join(agentLog, 'log'), { recursive: true });
      for (const suffix of ['', '-wal']) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one file at a time.
        const bytes = await guest.bytes(`state-a/log/agent.db${suffix}`);
        if (bytes !== null) {
          writeFileSync(join(agentLog, 'log', `agent.db${suffix}`), bytes);
        }
      }
      const texts = [...outputs, serving.log(), agent?.output() ?? ''];
      for (const secret of [credentials.agent_credential, hubCredential]) {
        expect(scanFolder(join(scratch, 'hub'), secret).holding).toEqual([]);
        expect(scanFolder(agentLog, secret).holding).toEqual([]);
        expect(textsHolding(texts, secret)).toEqual([]);
      }
      expect(scanFolder(agentLog, '').scanned).toContain(join('log', 'agent.db'));
    });
  });
}
