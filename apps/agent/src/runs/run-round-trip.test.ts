import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import type { RunRecord } from '@handspike/hub/src/database/runs.js';
import { stateShiftLog } from '@handspike/hub/src/database/stores.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { runPusher } from '@handspike/hub/src/runs/push.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { beforeEach, expect, test } from 'vite-plus/test';

import { agentApp } from '../http/app.js';
import { captureGraceMs, defaultCaptureBoundMs, startCheckIns } from '../report/check-in.js';
import type { CheckInLoop, Timers } from '../report/check-in.js';
import { sendReport } from '../report/hub-client.js';
import { prepareStateFolder } from '../state/folder.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { settleRunsAtStart } from './at-start.js';
import { startRunQueue } from './queue.js';
import type { RunQueue } from './queue.js';

// Runs of operations between the real Hub and the real Agent, over HTTP on the loopback
// (ADR-0044): the Hub's `pushRun` calls the Agent's run call, the Agent works the run with the
// built-in formulas through the local executor in a scratch home, logs each status, and its
// check-in loop reports them to the Hub, which folds them into its record of the run.

const uid = process.getuid?.() ?? 0;
const version = '0.5.2';
const node = nodeIdentitySchema.parse('node-a');
const intervalSeconds = 900;
const platform = 'linux';

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-run-round-trip');
});

// Timers the test fires by hand. A check-in waits the interval exactly (`random` is 0.5); a
// capture's bound and grace are never fired; every other timer is a retry after no answer.
type HandTimers = Timers & {
  readonly fire: (kind: 'check-in' | 'retry') => void;
  readonly has: (kind: 'check-in' | 'retry') => boolean;
};

function timerKind(ms: number): 'check-in' | 'retry' | 'capture' {
  if (ms === intervalSeconds * 1000) {
    return 'check-in';
  }
  return ms === defaultCaptureBoundMs || ms === captureGraceMs ? 'capture' : 'retry';
}

function handTimers(): HandTimers {
  const pending = new Set<{ readonly ms: number; readonly run: () => void }>();
  const find = (kind: 'check-in' | 'retry') =>
    [...pending].find(({ ms }) => timerKind(ms) === kind);
  return {
    fire: (kind) => {
      const due = find(kind);
      if (due === undefined) {
        throw new Error(`No ${kind} timer is set.`);
      }
      pending.delete(due);
      due.run();
    },
    has: (kind) => find(kind) !== undefined,
    set: (ms, run) => {
      const timer = { ms, run };
      pending.add(timer);
      return () => {
        pending.delete(timer);
      };
    },
  };
}

// Polls `condition` on the loopback's own pace until it holds, failing after `timeoutMs`.
async function until(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${what}.`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded polling on loopback I/O.
    await Bun.sleep(5);
  }
}

// A real host whose programs run with a plain PATH, for the local executor in a scratch home.
function scratchHost(home: string): Host {
  const handle = processHandle();
  return {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
    home,
    platform,
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<Host> as Host;
}

// The Hub over its own database, served on the loopback, that can be stopped and started again on
// the same port, with the Node paired at the Agent's origin and the Hub's real `pushRun`.
type LiveHub = {
  readonly database: Database;
  readonly push: (operations: readonly RunOperation[]) => Promise<RunIdentity>;
  readonly record: (run: RunIdentity) => RunRecord;
  origin: string;
  readonly stop: () => Promise<void>;
  readonly start: () => void;
};

// The Agent: its HTTP app, check-in loop, and run queue on a real state folder.
type LiveAgent = {
  readonly loop: CheckInLoop;
  readonly queue: RunQueue;
  readonly timers: HandTimers;
  readonly home: string;
  readonly stop: () => Promise<void>;
};

type RoundTrip = { readonly hub: LiveHub; readonly agent: LiveAgent };

const now = (): string => new Date().toISOString();

async function startRoundTrip(): Promise<RoundTrip> {
  // The Agent serves first, so the Hub can pair the Node at its real origin; its app is set once
  // the pairing exists.
  const serving: { app?: ReturnType<typeof agentApp> } = {};
  const agentServer = Bun.serve({
    fetch: async (request) =>
      serving.app === undefined
        ? new Response('not ready', { status: 503 })
        : serving.app.fetch(request),
    hostname: '127.0.0.1',
    port: 0,
  });
  const agentOrigin = `http://127.0.0.1:${agentServer.port}`;

  // What is opened so far, closed in reverse when a later step throws, so nothing leaks.
  const closers: (() => Promise<void> | void)[] = [async () => agentServer.stop(true)];
  try {
    const database = openDatabase(join(scratch, 'hub.db'));
    closers.push(() => database.close());
    const issued = nodeCredentials(database).pair(node, now(), agentOrigin);
    const hubServe = hubApp({
      authenticate: authenticateWith(nodeCredentials(database)),
      readiness: () => undefined,
      recordReport: reportRecorder(database, now),
      version,
    });
    let hubServer: ReturnType<typeof Bun.serve> | undefined;
    let hubPort = 0;
    const pusher = runPusher({ database, now, version });
    const runs = runStore(database);
    const hub: LiveHub = {
      database,
      origin: '',
      push: async (operations) => {
        const result = await pusher.pushRun(node, operations);
        if (result.kind !== 'pushed' || result.outcome !== 'accepted') {
          throw new Error(`The push was not accepted: ${JSON.stringify(result)}`);
        }
        return result.run;
      },
      record: (run) => {
        const record = runs.get(run);
        if (record === undefined) {
          throw new Error(`The Hub holds no run ${run}.`);
        }
        return record;
      },
      start: () => {
        hubServer = Bun.serve({ fetch: hubServe.fetch, hostname: '127.0.0.1', port: hubPort });
        hubPort = hubServer.port ?? 0;
        hub.origin = `http://127.0.0.1:${hubPort}`;
      },
      stop: async () => {
        await hubServer?.stop(true);
        hubServer = undefined;
      },
    };
    hub.start();
    closers.push(async () => hub.stop());

    const paths = prepareStateFolder(join(scratch, 'agent'), uid, platform, () => {});
    const home = join(scratch, 'home');
    mkdirSync(home);
    const timers = handTimers();
    const controller = new AbortController();
    let captures = 0;
    const log = openLocalLog({ now: now(), paths, platform });
    let openLog = (): LocalLog => log;
    closers.push(() => openLog().close());
    const endAtStart = settleRunsAtStart(log, now());
    const loop = startCheckIns({
      // Each capture finds something new, so each logs one `observed` entry.
      capture: async () => {
        captures += 1;
        return [
          { data: { capture: captures }, provider: 'probe', status: 'captured', summary: '' },
        ];
      },
      clock: () => new Date(),
      completedAttempts: () => [],
      facts: {
        formulas: [...builtInFormulas.values()].map(({ name, version: at }) => ({
          name,
          version: at,
        })),
        instance: newInstanceIdentity(),
        versions: { agent: version },
      },
      intervalSeconds,
      log,
      moveAside: (old, at) => moveAsideForConflict(old, { now: at, paths, platform }),
      random: () => 0.5,
      send: async (report, signal) =>
        sendReport({
          credential: issued.agentCredential,
          fetch: async (url, init) => fetch(url, init),
          hubOrigin: hub.origin,
          report,
          signal,
          version,
        }),
      signal: controller.signal,
      timers,
      warn: () => {},
    });
    openLog = () => loop.log();
    closers.push(async () => {
      controller.abort();
      await loop.idle();
    });
    const queue = startRunQueue({
      backupDir: () => join(scratch, 'backups'),
      clock: () => new Date(),
      endAtStart,
      executor: localExecutor(scratchHost(home), new AbortController().signal),
      formulas: builtInFormulas,
      loop,
      signal: controller.signal,
      warn: () => {},
    });
    closers.push(async () => {
      controller.abort();
      await queue.idle();
    });
    serving.app = agentApp({
      instance: newInstanceIdentity(),
      pairing: {
        agentCredential: issued.agentCredential,
        hubCredentialSha256: issued.hubCredentialSha256,
        hubOrigin: hub.origin,
        node,
      },
      readiness: () => loop.log().readiness(),
      runs: queue,
      version,
    });
    const agent: LiveAgent = {
      home,
      loop,
      queue,
      stop: async () => {
        controller.abort();
        await queue.idle();
        await loop.idle();
        loop.log().close();
        await agentServer.stop(true);
      },
      timers,
    };
    // The check-in at start reports, so the Hub holds the Node's log and its Agent's version.
    await loop.idle();
    return { agent, hub };
  } catch (error) {
    for (const close of closers.toReversed()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each closes after the one opened later.
      await close();
    }
    throw error;
  }
}

async function stopRoundTrip({ agent, hub }: RoundTrip): Promise<void> {
  await agent.stop();
  await hub.stop();
  hub.database.close();
}

// The identity of the `files.file` operation that writes `~/<name>`: its formula and subject.
const idOf = (name: string): string => `files.file:~/${name}`;

// The name an operation identity of `idOf` was built from.
const nameOf = (id: string): string => id.replace('files.file:~/', '');

// A `files.file` operation that writes `~/<name>` in the scratch home.
const write = (
  name: string,
  requires: readonly string[] = [],
  extra: { content?: string; syntax?: 'bash' } = {},
): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 2,
  id: idOf(name),
  inputs: { content: extra.content ?? `${name}\n`, path: `~/${name}`, replaces: null, ...extra },
  requires: requires.map(idOf),
});

// Ten operations: the fourth, `bad`, fails for real, as `bash -n` rejects its content before
// anything is written. `needs-bad` and `needs-bad-and-a` require it directly, `needs-needs-bad`
// through `needs-bad`; the rest are independent of it, `needs-c` requiring a completed one.
const tenOperations: readonly RunOperation[] = [
  write('a'),
  write('b'),
  write('c'),
  write('bad', [], { content: 'if then fi\n', syntax: 'bash' }),
  write('needs-bad', ['bad']),
  write('needs-needs-bad', ['needs-bad']),
  write('f'),
  write('needs-bad-and-a', ['bad', 'a']),
  write('needs-c', ['c']),
  write('i'),
];

const dependents = new Set(['needs-bad', 'needs-needs-bad', 'needs-bad-and-a']);

// The entries of a log, each as `<kind> <what>`: the event of a run entry, the operation's name and
// status of an operation entry, and `observed` for a capture's entry. With `run`, only that run's entries
// and the `observed` entries are kept.
type Told = { readonly kind: string; readonly payload: unknown };

function story(entries: readonly Told[], run?: RunIdentity): string[] {
  return entries.flatMap(({ kind, payload }) => {
    const fields = payload as Record<string, unknown>;
    if (kind === 'observed') {
      return ['observed'];
    }
    if (run !== undefined && fields.run !== run) {
      return [];
    }
    return kind === 'run'
      ? [`${String(fields.run)} ${String(fields.event)}`]
      : [`${String(fields.run)} ${nameOf(String(fields.operation))} ${String(fields.status)}`];
  });
}

const agentEntries = (log: LocalLog) => log.readSince(0, 10_000);

const hubHistory = (hub: LiveHub) => stateShiftLog(hub.database).list(node);

// The entries of a log from the acceptance of `run` on, as `story` tells them with the run's
// identity left out.
function storyFrom(entries: readonly Told[], run: RunIdentity): string[] {
  const told = story(entries, run);
  const from = told.indexOf(`${run} accepted`);
  return told.slice(from).map((line) => line.replace(`${run} `, ''));
}

const ended = (hub: LiveHub, run: RunIdentity) => (): boolean =>
  hub.record(run).endedAt !== undefined;

test('a run of ten whose fourth fails skips what requires it, completes the rest, and ends on the Hub', async () => {
  const trip = await startRoundTrip();
  const { agent, hub } = trip;
  try {
    const run = await hub.push(tenOperations);
    await until(ended(hub, run), 'the Hub holds the run as ended');
    await agent.queue.idle();
    await agent.loop.idle();

    const record = hub.record(run);
    expect(record.outcome).toBe('accepted');
    expect(record.operations.map(({ id }) => id)).toEqual(tenOperations.map(({ id }) => id));
    const byName = new Map(record.operations.map((operation) => [nameOf(operation.id), operation]));

    // The fourth failed, for real, with the program's output in its detail; nothing was written.
    const bad = byName.get('bad');
    expect(bad).toMatchObject({ outcomeUnknown: false, status: 'failed' });
    expect(bad?.detail).toContain('bash -n rejected it');
    expect(bad?.detail).toMatch(/syntax error/u);
    expect(existsSync(join(agent.home, 'bad'))).toBe(false);

    // What requires it, directly or through another, is skipped and was never tried.
    for (const name of dependents) {
      const operation = byName.get(name);
      expect(operation?.status, name).toBe('skipped');
      expect(existsSync(join(agent.home, name)), name).toBe(false);
    }
    expect(byName.get('needs-bad')?.detail).toBe(`requires ${idOf('bad')}, which failed`);
    expect(byName.get('needs-bad-and-a')?.detail).toBe(`requires ${idOf('bad')}, which failed`);
    // Through another, the detail names the skipped requirement and the failure behind it.
    expect(byName.get('needs-needs-bad')?.detail).toBe(
      `requires ${idOf('needs-bad')}, which was skipped because ${idOf('bad')} failed`,
    );

    // The independent ones completed, and wrote their files.
    const independent = [...byName.keys()].filter(
      (name) => name !== 'bad' && !dependents.has(name),
    );
    expect(independent).toEqual(['a', 'b', 'c', 'f', 'needs-c', 'i']);
    for (const name of independent) {
      expect(byName.get(name)?.status, name).toBe('completed');
      expect(byName.get(name)?.detail, name).toMatch(/^wrote \d+ bytes/u);
      expect(existsSync(join(agent.home, name)), name).toBe(true);
    }

    // The Agent's log tells the run step by step, with the capture's `observed` entry before
    // `ended`, and the Hub holds the same log entry for entry.
    const logged = agentEntries(agent.loop.log());
    expect(storyFrom(logged, run)).toEqual([
      'accepted',
      'a working',
      'a completed',
      'b working',
      'b completed',
      'c working',
      'c completed',
      'bad working',
      'bad failed',
      'needs-bad skipped',
      'needs-needs-bad skipped',
      'needs-bad-and-a skipped',
      'f working',
      'f completed',
      'needs-c working',
      'needs-c completed',
      'i working',
      'i completed',
      'observed',
      'ended',
    ]);
    expect(hubHistory(hub).map(({ digest, sequence }) => ({ digest, sequence }))).toEqual(
      logged.map(({ digest, sequence }) => ({ digest, sequence })),
    );
    // The detail the Hub holds is the one the Agent logged.
    const loggedFailure = logged.find(({ kind, payload }) => {
      const fields = payload as { operation?: string; status?: string };
      return kind === 'operation' && fields.operation === idOf('bad') && fields.status === 'failed';
    });
    expect((loggedFailure?.payload as { detail?: string } | undefined)?.detail).toBe(bad?.detail);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

// ADR-0044: an operation skipped because it requires the failed one through another names the
// failed one too.
test('an operation that requires the failed one through another names the failed one', async () => {
  const trip = await startRoundTrip();
  const { hub } = trip;
  try {
    const run = await hub.push([
      write('bad', [], { content: 'if then fi\n', syntax: 'bash' }),
      write('needs-bad', ['bad']),
      write('needs-needs-bad', ['needs-bad']),
    ]);
    await until(ended(hub, run), 'the Hub holds the run as ended');
    const through = hub.record(run).operations.find(({ id }) => id === idOf('needs-needs-bad'));
    expect(through?.status).toBe('skipped');
    expect(through?.detail).toContain(idOf('bad'));
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

test('a run waits while the Hub cannot hold its working entry, and its statuses arrive in order once it can', async () => {
  const trip = await startRoundTrip();
  const { agent, hub } = trip;
  try {
    // The Hub stops serving reports; the push, which the Hub makes itself, still reaches the Agent.
    await hub.stop();
    const operations = [write('one'), write('two', ['one']), write('three')];
    const run = await hub.push(operations);

    // The Agent logs the first operation as working and reports, which gets no answer.
    const working = (): boolean =>
      storyFrom(agentEntries(agent.loop.log()), run).includes('one working');
    await until(working, 'the Agent logs the first operation as working');
    await agent.loop.idle();
    expect(agent.timers.has('retry')).toBe(true);

    // A retry while the Hub is still down gets no answer either, and the run still waits.
    agent.timers.fire('retry');
    await agent.loop.idle();
    expect(agent.timers.has('retry')).toBe(true);

    // Nothing started: the log ends at the gate, no file was written, the Hub holds no status.
    expect(storyFrom(agentEntries(agent.loop.log()), run)).toEqual(['accepted', 'one working']);
    for (const name of ['one', 'two', 'three']) {
      expect(existsSync(join(agent.home, name)), name).toBe(false);
    }
    expect(hub.record(run).outcome).toBe('accepted');
    expect(hub.record(run).operations.map(({ status }) => status)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    const heldWhileDown = hubHistory(hub).length;
    expect(story(hubHistory(hub), run)).toEqual(['observed']);

    // The Hub comes back on the same port, and the retry replays what it missed.
    hub.start();
    agent.timers.fire('retry');
    await until(ended(hub, run), 'the Hub holds the run as ended');
    await agent.queue.idle();
    await agent.loop.idle();

    expect(hub.record(run).operations.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: idOf('one'), status: 'completed' },
      { id: idOf('two'), status: 'completed' },
      { id: idOf('three'), status: 'completed' },
    ]);
    // Every status arrived, in the order the Agent logged it, after what the Hub held before.
    const history = hubHistory(hub);
    const logged = agentEntries(agent.loop.log());
    expect(history.map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: history.length }, (_unused, index) => index + 1),
    );
    expect(history.map(({ digest, sequence }) => ({ digest, sequence }))).toEqual(
      logged.map(({ digest, sequence }) => ({ digest, sequence })),
    );
    expect(history.length).toBeGreaterThan(heldWhileDown);
    expect(storyFrom(history, run)).toEqual([
      'accepted',
      'one working',
      'one completed',
      'two working',
      'two completed',
      'three working',
      'three completed',
      'observed',
      'ended',
    ]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

test('a run pushed while another is working waits behind it', async () => {
  const trip = await startRoundTrip();
  const { agent, hub } = trip;
  try {
    // The Hub stops serving reports, so the first run holds at its first operation's gate.
    await hub.stop();
    const first = await hub.push([write('first-1'), write('first-2')]);
    await until(
      () => storyFrom(agentEntries(agent.loop.log()), first).includes('first-1 working'),
      'the first run works its first operation',
    );
    const second = await hub.push([write('second-1'), write('second-2')]);
    expect(agent.queue.held()).toBe(2);
    await agent.loop.idle();
    expect(storyFrom(agentEntries(agent.loop.log()), first)).toEqual([
      'accepted',
      'first-1 working',
    ]);

    hub.start();
    agent.timers.fire('retry');
    await until(
      () => ended(hub, first)() && ended(hub, second)(),
      'the Hub holds both runs as ended',
    );
    await agent.queue.idle();
    await agent.loop.idle();

    // In the Hub's history, the second run is accepted while the first works, and nothing of it
    // starts until the first has ended.
    const told = story(hubHistory(hub)).filter((line) => line !== 'observed');
    expect(told).toEqual([
      `${first} accepted`,
      `${first} first-1 working`,
      `${second} accepted`,
      `${first} first-1 completed`,
      `${first} first-2 working`,
      `${first} first-2 completed`,
      `${first} ended`,
      `${second} second-1 working`,
      `${second} second-1 completed`,
      `${second} second-2 working`,
      `${second} second-2 completed`,
      `${second} ended`,
    ]);
    for (const run of [first, second]) {
      expect(hub.record(run).operations.every(({ status }) => status === 'completed')).toBe(true);
    }
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);
