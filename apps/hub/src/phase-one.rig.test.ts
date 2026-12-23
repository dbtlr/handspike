import { Database, SQLiteError } from 'bun:sqlite';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import type { StateAnswer } from '@handspike/api/requests.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { childPath } from '@handspike/engine/executor/path.js';
import { inventorySchema } from '@handspike/engine/inventory/schema.js';
import { agentStateUnderHome } from '@handspike/service/state-folder.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

import type { DeclarationJson } from './adoption/declaration.js';
import { hubAccount } from './adoption/declaration.js';
import { adoptionFormulas } from './adoption/formulas.js';
import { behindStore } from './database/behind.js';
import { readInventory } from './database/inventory.js';
import { openExistingDatabase } from './database/open.js';
import { runStore } from './database/runs.js';
import { gapLog, lastReports, stateShiftLog } from './database/stores.js';
import { updateStore } from './database/updates.js';
import { probeHub } from './service.js';
import { ElevationRefusedError } from './ssh/errors.js';
import {
  loginOf,
  closeRigNode,
  openRigShell,
  rigAgentAnswers,
  rigAgentService,
  rigBuilds,
  rigGateway,
  rigKinds,
  rigRootCopy,
  rigMachine,
  rigServerPattern,
  rigShellCopy,
  rigTarget,
} from './ssh/rig.js';
import type { RigMachine, RigScriptResult, RigShell } from './ssh/rig.js';

// Phase 1's done-state on each machine of the test rig (ssh/rig.ts), which must run, with
// HANDSPIKE_RIG=1: the compiled Hub, serving in a child process at the Mac's address on the rig's
// network, makes the machine a Node with the core's adoption formulas alone, in the arrangement
// `rigServerPattern` picks: the one account with no pattern on Debian, the server pattern's
// LaunchDaemon on macOS, where the rig account has no desktop session. The Hub checks an apply
// from the Node's own CLI against its grants. The Agent applies the operations and reports the
// results. After a disconnect, the Agent replays what changed and the Hub finishes what it owes.
// Restarting the Hub on the same database and port tests loss of the Hub. Stopping the Agent’s
// service tests loss of the Agent. The tests of a machine run in order, each from where the one before left it. When the
// file ends, it removes what adoption and the test made, so the file can run again on the same rig.
// Run the rig test files one at a time.

vi.setConfig({ hookTimeout: 600_000, testTimeout: 600_000 });

const builds = rigBuilds();
afterAll(() => {
  builds.remove();
});

/** The Node's check-in interval, in seconds, as its file in the Fleet configuration sets it. */
const checkInInterval = 20;

/** The file the Fleet configuration declares for the Node, relative to its home. */
const declaredPath = '.handspike-rig-proof';
const declaredText = 'declared by the Fleet configuration\n';
const handEdited = 'changed by hand\n';
const fileOperation = `files.file:~/${declaredPath}`;

/** Polls `read` until `holds` accepts what it gives, failing with `what` after `timeoutMs`. */
async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  holds: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling the rig until the deadline.
    const value = await read();
    if (holds(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${what}; last seen: ${JSON.stringify(value)}`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling the rig until the deadline.
    await Bun.sleep(1000);
  }
}

/** Writes the Fleet configuration checkout: the Node's file, with `grants`, and the file it owns. */
function writeFleet(checkout: string, rig: RigMachine, node: NodeIdentity, grants: string[]) {
  const files: Record<string, string> = {
    [`fleet/hosts/${node}.yaml`]: [
      `name: ${node}`,
      `os: ${rig.kind === 'linux' ? 'debian' : 'darwin'}`,
      `checkInInterval: ${String(checkInInterval)}`,
      `grants: [${grants.join(', ')}]`,
      '',
    ].join('\n'),
    [`layers/base/files/${declaredPath}`]: declaredText,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
}

/** A port free at `hostname` now, for a Hub that must come back at the same origin. */
function freePort(hostname: string): number {
  const probe = Bun.serve({ fetch: () => new Response(), hostname, port: 0 });
  const port = probe.port ?? 0;
  void probe.stop(true);
  return port;
}

/** The environment of the Hub's processes: a plain PATH, where `ssh` is, and a scratch home. */
function hubEnv(home: string): Record<string, string> {
  return { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
}

/**
 * The compiled Hub serving in a child process, over `database` and the checkout `fleet`, at
 * `origin`, which `start` brings back after `stop`. Its output goes to `log`, appended.
 */
function hubProcess({
  binary,
  buildsFolder,
  database,
  fleet,
  gateway,
  home,
  log,
}: {
  binary: string;
  buildsFolder: string;
  database: string;
  fleet: string;
  gateway: string;
  home: string;
  log: string;
}) {
  const port = freePort(gateway);
  const listen = `${gateway}:${String(port)}`;
  const origin = `https://${listen}`;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  // The Hub serves only TLS: it is healthy once `service status`'s probe, which verifies
  // it by the trust anchor its store holds, finds it ok.
  const healthy = async (): Promise<boolean> => {
    const [row] = await probeHub({
      host: { cwd: home, env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_LISTEN: listen } },
      signal: AbortSignal.timeout(5000),
    });
    return row?.value.startsWith('ok,') ?? false;
  };
  return {
    log,
    origin,
    start: async () => {
      const out = openSync(log, 'a');
      try {
        child = Bun.spawn(
          [binary, 'serve', '--listen', listen, '--fleet', fleet, '--builds', buildsFolder],
          {
            env: { ...hubEnv(home), HANDSPIKE_HUB_DATABASE: database },
            stderr: out,
            stdin: 'ignore',
            stdout: out,
          },
        );
      } finally {
        closeSync(out);
      }
      await until('the Hub answers its health check', healthy, (up) => up, 30_000);
    },
    stop: async () => {
      if (child === undefined) {
        return;
      }
      const stopping = child;
      child = undefined;
      stopping.kill('SIGTERM');
      const ended = await Promise.race([stopping.exited, Bun.sleep(30_000).then(() => 'late')]);
      if (ended === 'late') {
        stopping.kill('SIGKILL');
        await stopping.exited;
        throw new Error('The Hub did not stop within 30 seconds of SIGTERM.');
      }
    },
  };
}

// A binary's SHA-256, compared in place of its bytes, which a deep comparison walks slowly.
const sha256 = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

/** Runs the compiled Hub once with `args`, and answers how it ended. */
async function hubCommand(
  binary: string,
  home: string,
  args: string[],
  input?: string,
): Promise<RigScriptResult> {
  const child = Bun.spawn([binary, ...args], {
    env: hubEnv(home),
    stderr: 'pipe',
    stdin: input === undefined ? 'ignore' : new Blob([input]),
    stdout: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stderr, stdout };
}

const storedInventorySchema = z.object({
  inventory: inventorySchema,
  receivedAt: z.string(),
  sequence: z.number(),
});

const adoptionResultSchema = z.object({
  inspection: inventorySchema,
  operations: z.array(
    z.object({
      account: z.string(),
      detail: z.string().nullable(),
      operation: z.string(),
      status: z.string(),
    }),
  ),
  reportedAt: z.string().nullable(),
  state: z.string(),
});

/** What `handspike apply` writes to stdout, as far as the test reads it. */
const applyResultSchema = z.object({
  outcome: z.string(),
  record: runRecordSchema.optional(),
  run: z.string().optional(),
});

/** Reads stdout as JSON with `schema`, failing with everything the command printed. */
function parsed<T>(schema: z.ZodType<T>, ran: RigScriptResult): T {
  try {
    return schema.parse(JSON.parse(ran.stdout));
  } catch (error) {
    throw new Error(
      `Could not read the output (exit ${String(ran.code)}): ${String(error)}\nstdout: ${ran.stdout}\nstderr: ${ran.stderr}`,
      { cause: error },
    );
  }
}

describe.each(rigKinds.map((kind) => [kind, rigMachine(kind)] as const))('on %s', (_kind, rig) => {
  if (rig === undefined) {
    test.skip('the rig runs no such machine', () => {});
    return;
  }
  const node = nodeIdentitySchema.parse(`rig-${rig.kind}`);
  const target = rigTarget(rig);
  // The file's own scratch folder, which outlives each test: the Hub's state, its checkout, its home.
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, `phase-one-rig-${rig.kind}-`));
  const checkout = join(scratch, 'fleet');
  const home = join(scratch, 'home');
  const database = join(scratch, 'state', 'hub.db');
  let hubBinary = '';
  let hub: ReturnType<typeof hubProcess> | undefined;
  let shell: RigShell | undefined;

  const theHub = () => {
    if (hub === undefined) {
      throw new Error('The Hub was not started.');
    }
    return hub;
  };
  // The test's own connection, opened after adoption, so that adoption alone installs what the
  // Hub runs on the machine. Without the server pattern it runs the managed account's own copy of
  // the executor, which adoption placed, and so acts only as that account, never as root.
  let opening: Promise<RigShell> | undefined;
  const theShell = async (): Promise<RigShell> => {
    opening ??= openRigShell({ builds, copy: rigShellCopy(rig), folder: scratch, rig });
    shell = await opening;
    return shell;
  };

  /** Reads the Hub's database, which its process holds open, in a connection of the test's. */
  const fromHub = <T>(read: (opened: Database) => T): T => {
    const opened = openExistingDatabase(database);
    try {
      return read(opened);
    } finally {
      opened.close();
    }
  };

  /** Runs the Node's CLI on the machine as the managed account. */
  const cli = async (...args: string[]): Promise<RigScriptResult> => {
    // The Node's CLI is the file beside the Agent's binary, which nothing puts on PATH.
    const login = await (await theShell()).executor('login');
    const ran = await login.run(resolvePath(login, '~/.local/bin/handspike'), args);
    if (ran === undefined) {
      throw new Error('The CLI is not on the machine.');
    }
    return { code: ran.code, stderr: ran.stderr, stdout: ran.stdout };
  };

  /** Runs a shell script on the machine as the managed account. */
  const guest = async (script: string) => (await theShell()).run('login', script);

  /** Runs a Hub command on the Hub's database. */
  const hubDo = (...args: string[]) =>
    hubCommand(hubBinary, home, [...args, '--database', database]);

  const apply = () => cli('apply', '--yes', '--format', 'json');
  const readPlan = async () => {
    const result = await cli('plan', '--format', 'json');
    return parsed(planAnswerSchema, result);
  };

  const state = async (): Promise<StateAnswer> => {
    const ran = await cli('state', '--format', 'json');
    expect(ran.code, ran.stderr).toBe(0);
    return parsed(stateAnswerSchema, ran);
  };

  /** The declared file's text on the machine, or null when it is not there. */
  const declaredFile = async (): Promise<string | null> => {
    const login = await (await theShell()).executor('login');
    const bytes = await login.readFile(resolvePath(login, `~/${declaredPath}`));
    return bytes === null ? null : new TextDecoder().decode(bytes);
  };

  /**
   * The Agent's own log on the machine: its identity and its last sequence, read from a copy of its
   * database and write-ahead log, or undefined when the copy is torn, as when the Agent
   * checkpointed between the two reads.
   */
  let copies = 0;
  const agentLog = async (): Promise<{ identity: string; sequence: number } | undefined> => {
    const login = await (await theShell()).executor('login');
    copies += 1;
    const folder = join(scratch, `agent-log-${String(copies)}`);
    mkdirSync(folder);
    const logFolder = resolvePath(login, `~/${agentStateUnderHome}/log`);
    for (const suffix of ['', '-wal']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the database before its write-ahead log.
      const bytes = await login.readFile(join(logFolder, `agent.db${suffix}`));
      if (bytes !== null) {
        writeFileSync(join(folder, `agent.db${suffix}`), bytes);
      }
    }
    if (!existsSync(join(folder, 'agent.db'))) {
      throw new Error(
        `The Agent's log is not at ${logFolder}, which holds ${JSON.stringify(await login.list(logFolder))}.`,
      );
    }
    const copy = new Database(join(folder, 'agent.db'));
    try {
      const identity = copy
        .query<{ identity: string }, []>('SELECT identity FROM log_identity')
        .get();
      const last = copy
        .query<{ sequence: number | null }, []>('SELECT MAX(sequence) AS sequence FROM log_entry')
        .get();
      return identity === null
        ? undefined
        : { identity: identity.identity, sequence: last?.sequence ?? 0 };
    } catch (error) {
      if (error instanceof SQLiteError) {
        return undefined;
      }
      throw error;
    } finally {
      copy.close();
      rmSync(folder, { force: true, recursive: true });
    }
  };

  /**
   * Stops or starts the Agent's service, as adoption installed it: the account's own systemd user
   * unit, with lingering, on Linux; the LaunchDaemon, which root boots, on macOS.
   */
  const agentService = async (action: 'stop' | 'start'): Promise<void> => {
    const { as, script } = rigAgentService(rig, action);
    const ran = await (await theShell()).run(as, script);
    expect(ran.code, ran.stderr).toBe(0);
  };

  // The Agent's listener takes only the machine's loopback address, so its health is
  // asked on the machine itself.
  const agentAnswers = async (): Promise<boolean> => rigAgentAnswers(rig);

  beforeAll(async () => {
    const [hubBuild] = await Promise.all([
      builds.build('darwin-arm64', 'hub'),
      builds.build(target, 'agent'),
      builds.build(target, 'cli'),
    ]);
    hubBinary = hubBuild;
    mkdirSync(home, { recursive: true });
    writeFleet(checkout, rig, node, []);
    hub = hubProcess({
      binary: hubBinary,
      buildsFolder: builds.folder(),
      database,
      fleet: checkout,
      gateway: rigGateway(rig),
      home,
      log: join(scratch, 'hub.log'),
    });
    await hub.start();
  });

  afterAll(async () => {
    try {
      try {
        await closeRigNode(rig, shell, builds, scratch, declaredPath);
      } finally {
        await hub?.stop();
      }
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  const inspectInventory = async (refresh = false) => {
    const result = await hubCommand(hubBinary, home, [
      'node',
      'inventory',
      node,
      '--database',
      database,
      ...(refresh ? ['--refresh'] : []),
    ]);
    expect(result.code, result.stderr).toBe(0);
    return parsed(storedInventorySchema, result);
  };

  test('standalone inspection needs no Agent build or pairing and finds software outside PATH', async () => {
    const file = join(scratch, 'inspect.json');
    writeFileSync(
      file,
      JSON.stringify({
        address: rig.address,
        bootstrap: { account: rig.user },
        host_keys: rig.hostKeys,
        needs_facts: ['program:sh', 'writable:~'],
        port: rig.port,
      }),
      { mode: 0o600 },
    );
    const result = await hubCommand(
      hubBinary,
      home,
      ['node', 'inspect', '--declaration', file, '--database', database],
      `${loginOf(rig).password}\n`,
    );
    expect(result.code, result.stderr).toBe(0);
    const report = parsed(inventorySchema, result);
    expect(report.account).toBe(rig.user);
    expect(report.memoryBytes).toBeGreaterThan(0);
    expect(report.cores).toBeGreaterThan(0);
    expect(report.disks.some((d) => d.mount === '/' && d.totalKiB > 0)).toBe(true);
    expect(report.facts['program:sh']?.status).toBe('yes');
    expect(report.facts['writable:~']?.status).toBe('yes');
    expect(report.software.some((s) => s.path === '/bin/sh')).toBe(true);
    if (rig.kind === 'macos') {
      expect(report.software.some((s) => s.path === '/opt/homebrew/bin/brew')).toBe(true);
      expect(report.facts.homebrew?.status).toBe('yes');
      expect(report.facts['writable:/opt/homebrew']?.status).toBe('no');
      expect(report.facts['xcode-tools']?.status).toBe('yes');
      expect(report.facts.git?.status).toBe('yes');
    } else {
      expect(report.facts.git?.status).toBe('no');
    }
    expect(fromHub((opened) => readInventory(opened, node))).toBeUndefined();
    expect(fromHub((opened) => lastReports(opened).get(node))).toBeUndefined();
  });

  test('the compiled Hub adopts the machine and receives the first Agent report', async () => {
    const declaration = join(scratch, 'declaration.json');
    const json = {
      account: rig.user,
      address: rig.address,
      bootstrap: { account: rig.user },
      host_keys: rig.hostKeys,
      hub_url: theHub().origin,
      needs_facts: ['program:sh'],
      node,
      port: rig.port,
      system: rig.kind,
      ...(rigServerPattern(rig) ? { pattern: 'server' as const } : {}),
    } satisfies DeclarationJson;
    writeFileSync(declaration, JSON.stringify(json), { mode: 0o600 });
    const ran = await hubCommand(
      hubBinary,
      home,
      [
        'node',
        'adopt',
        '--declaration',
        declaration,
        '--database',
        database,
        '--builds',
        builds.folder(),
      ],
      `${loginOf(rig).password}\n`,
    );
    expect(ran.code, `${ran.stderr}\n${readFileSync(theHub().log, 'utf8')}`).toBe(0);
    const result = parsed(adoptionResultSchema, ran);
    expect(result.inspection.account).toBe(rig.user);
    expect(result.inspection.facts['program:sh']?.status).toBe('yes');
    expect(result.operations.map(({ operation, status }) => [operation, status])).toEqual(
      result.operations.map(({ operation }) => [operation, 'completed']),
    );
    expect(result.state).toBe('reported');
    expect(result.reportedAt).not.toBeNull();
    // Only the core's adoption formulas carry the run: access, the Agent, and the built-in one that
    // places a handspike binary.
    expect(
      result.operations.filter(
        ({ operation }) => !adoptionFormulas.has(operation.slice(0, operation.indexOf(':'))),
      ),
    ).toEqual([]);

    const login = await theShell();
    if (rigServerPattern(rig)) {
      // The server pattern's own account is what the Hub logs in as.
      expect((await login.run('login', `id ${hubAccount}`)).code).toBe(0);
      return;
    }
    // The one account, with no pattern: the Hub logged in as the account and acted only as it,
    // made no account of its own, installed nothing of root's, and left the account's sudo as it was.
    expect(new Set(result.operations.map(({ account }) => account))).toEqual(new Set([rig.user]));
    expect((await login.run('login', `id ${hubAccount}`)).code).not.toBe(0);
    expect((await login.run('login', `test -e ${rigRootCopy}`)).code).not.toBe(0);
    expect((await login.run('login', 'sudo -k -n true')).code).not.toBe(0);
    await expect(login.executor('root')).rejects.toBeInstanceOf(ElevationRefusedError);
  });

  test("the Node's CLI reaches the Hub, and the Agent runs at the interval its file sets", async () => {
    // The Agent reported no CLI beside it, so the Hub brought the Node to its version through the
    // update call, which placed the CLI alone. Pairing already wrote the CLI's
    // credential file.
    const update = await until(
      "the Hub brings the Node's CLI to its version",
      () => fromHub((opened) => updateStore(opened).get(node)),
      (seen) => seen?.state === 'current',
    );
    expect(update?.version).toBe(builds.version);
    const placed = fromHub((opened) => updateStore(opened).attempts(node));
    expect(placed.map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'succeeded']]);
    const login = await (await theShell()).executor('login');
    const cliBytes = await login.readFile(resolvePath(login, '~/.local/bin/handspike'));
    expect(cliBytes === null ? null : sha256(cliBytes)).toBe(
      sha256(await Bun.file(await builds.build(target, 'cli')).bytes()),
    );

    const answer = await until(
      `the Agent reports running at ${String(checkInInterval)} s`,
      state,
      (seen) => seen.lastReport?.intervalSeconds === checkInInterval,
    );
    expect(answer.node).toBe(node);
    expect(answer.behind).toBeNull();
  });

  test('scheduled and immediate inspections see new software and renew an unchanged inventory', async () => {
    const login = await (await theShell()).executor('login');
    const tool = resolvePath(login, '~/.local/bin/rig-new-tool');
    expect(await login.stat(tool)).toBeNull();
    await login.writeFile(tool, '#!/bin/sh\nexit 0\n', 0o700);
    try {
      const scheduled = await until(
        'the Agent lists the new executable',
        () =>
          fromHub((opened) =>
            readInventory(opened, node)?.inventory.software.some((entry) =>
              entry.path.endsWith('/rig-new-tool'),
            ),
          ),
        Boolean,
      );
      expect(scheduled).toBe(true);
      const first = await inspectInventory();
      const next = await inspectInventory(true);
      expect(next.sequence).toBeGreaterThan(first.sequence);
      expect(next.inventory.collectedAt).not.toEqual(first.inventory.collectedAt);
      expect(next.inventory.software.some((entry) => entry.path.endsWith('/rig-new-tool'))).toBe(
        true,
      );
    } finally {
      await login.remove(tool);
    }
    const latest = await inspectInventory(true);
    expect(latest.inventory.software.some((entry) => entry.path.endsWith('/rig-new-tool'))).toBe(
      false,
    );
    expect(fromHub((opened) => runStore(opened).list(node))).toEqual([]);
  });

  test('without the apply grant, an apply from the CLI is refused and nothing is pushed', async () => {
    const ran = await cli('apply', '--yes', '--format', 'json');
    // EX_NOPERM, the exit of NotGrantedError.
    expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(77);
    expect(ran.stderr).toContain('apply grant');
    expect(fromHub((opened) => runStore(opened).list(node))).toEqual([]);
    expect(await declaredFile()).toBeNull();
  });

  test('with the apply grant, plan then apply from the CLI places the declared file', async () => {
    // The Hub reads its checkout as it stands at each request, so the grant needs no restart.
    writeFleet(checkout, rig, node, ['apply']);

    const planned = await cli('plan', '--format', 'json');
    expect(planned.code, planned.stderr).toBe(0);
    const plan = parsed(planAnswerSchema, planned);
    if (plan.outcome !== 'planned') {
      throw new Error(`The Hub made no plan: ${JSON.stringify(plan.refusal)}`);
    }
    expect(plan.plan.run.map(({ operation }) => operation.id)).toContain(fileOperation);

    const applied = await cli('apply', '--yes', '--format', 'json');
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    const result = parsed(applyResultSchema, applied);
    expect(result.outcome).toBe('ended');
    expect(result.record?.operations.map(({ id, status }) => [id, status])).toEqual(
      plan.plan.run.map(({ operation }) => [operation.id, 'completed']),
    );

    expect(await declaredFile()).toBe(declaredText);
    const run = z.string().parse(result.run);
    const recorded = fromHub((opened) => runStore(opened).list(node));
    expect(recorded.map((each) => each.run)).toEqual([run]);
    expect(recorded[0]?.endedAt).toBeDefined();
    expect(recorded[0]?.operations.every(({ status }) => status === 'completed')).toBe(true);
    // The Hub plans again when the run ends, finds nothing left, and clears the Node.
    await until(
      'the Hub no longer holds the Node as behind',
      () => fromHub((opened) => behindStore(opened).get(node)),
      (behind) => behind === undefined,
      60_000,
    );
  });

  test('with the Hub down, the Agent logs a hand edit, and replays it with no gap once the Hub is back', async () => {
    const hubLog = () => fromHub((opened) => stateShiftLog(opened).list(node));
    const before = hubLog();
    const logs = [...new Set(before.map((entry) => entry.log))];
    expect(logs).toHaveLength(1);

    await theHub().stop();
    const stoppedAt = new Date().toISOString();
    // Read once the Hub has exited, so a report it recorded while stopping counts as held.
    let heldBefore = 0;
    let logged: { identity: string; sequence: number } | undefined;
    let startedAt = '';
    try {
      heldBefore = hubLog().at(-1)?.sequence ?? 0;
      const login = await (await theShell()).executor('login');
      await login.writeFile(resolvePath(login, `~/${declaredPath}`), handEdited, 0o644);

      // At least one check-in passes with the Hub down: the Agent captures the edit and logs it.
      logged = await until(
        'the Agent logs entries the Hub does not hold',
        agentLog,
        (log) => log !== undefined && log.sequence > heldBefore,
        (checkInInterval * 1.1 + 60) * 1000,
      );
    } finally {
      // The Hub comes back whatever happened, so the tests after this one find it serving. The time
      // is taken before it starts: it can record a replay before its health check first answers.
      startedAt = new Date().toISOString();
      await theHub().start();
    }
    if (logged === undefined) {
      throw new Error("The Agent's log could not be read.");
    }
    const loggedSequence = logged.sequence;
    expect(logged.identity).toBe(logs[0]);
    const after = await until(
      "the Hub holds the Agent's entries",
      hubLog,
      (entries) => (entries.at(-1)?.sequence ?? 0) >= loggedSequence,
    );
    // One log, every sequence from 1 with none missing, and no gap recorded.
    expect([...new Set(after.map((entry) => entry.log))]).toEqual(logs);
    expect(after.map((entry) => entry.sequence)).toEqual(after.map((_, at) => at + 1));
    expect(fromHub((opened) => gapLog(opened).list(node))).toEqual([]);
    // What the Agent logged while the Hub was down reached the Hub only after it came back.
    const replayed = after.filter(
      (entry) => entry.sequence > heldBefore && entry.sequence <= loggedSequence,
    );
    expect(replayed.length).toBeGreaterThan(0);
    for (const entry of replayed) {
      expect(entry.occurredAt >= stoppedAt && entry.occurredAt < startedAt).toBe(true);
      expect(entry.recordedAt >= startedAt).toBe(true);
    }
    expect(replayed.some((entry) => entry.kind === 'observed')).toBe(true);

    // The Agent's next scheduled check-in re-checks what it keeps, and the CLI shows the drift.
    const drifted = await until(
      'the Hub holds the declared file as drifted',
      state,
      (seen) =>
        seen.drift?.things.some(
          ({ outcome, thing }) => thing === fileOperation && outcome === 'drifted',
        ) === true,
    );
    expect(drifted.behind).toBeNull();
    expect(await declaredFile()).toBe(handEdited);
  });

  test('with the Agent down, an apply leaves the Node behind, and the Hub finishes it once the Agent returns', async () => {
    await agentService('stop');
    await until('the Agent stops answering', agentAnswers, (up) => !up, 60_000);
    const cached = await inspectInventory();
    const unavailable = await hubCommand(hubBinary, home, [
      'node',
      'inventory',
      node,
      '--database',
      database,
      '--refresh',
    ]);
    expect(unavailable.code).not.toBe(0);
    expect((await inspectInventory()).inventory.collectedAt).toBe(cached.inventory.collectedAt);
    const runsBefore = fromHub((opened) => runStore(opened).list(node)).length;

    const applied = await cli('apply', '--yes', '--format', 'json');
    // EX_TEMPFAIL, the exit of ApplyNotPushedError.
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(75);
    expect(parsed(applyResultSchema, applied).outcome).toBe('not-pushed');
    expect(fromHub((opened) => behindStore(opened).get(node)?.reason)).toBe('unreached');
    // The Hub records the run before it pushes; a push that never reached the Agent ends it
    // refused, with nothing carried out.
    const unreached = fromHub((opened) => runStore(opened).list(node)).slice(runsBefore);
    expect(unreached.map(({ outcome }) => outcome)).toEqual(['refused']);
    expect(unreached[0]?.operations.some(({ status }) => status === 'completed')).toBe(false);
    expect(await declaredFile()).toBe(handEdited);

    // No further command: the Agent's check-in at its start lets the Hub push the apply it owes.
    const restartedAt = new Date().toISOString();
    await agentService('start');
    await until(
      'the Hub finishes the apply and clears the Node',
      () =>
        fromHub((opened) => ({
          behind: behindStore(opened).get(node),
          runs: runStore(opened).list(node),
        })),
      ({ behind, runs }) =>
        behind === undefined &&
        runs.length > runsBefore + unreached.length &&
        runs.at(-1)?.endedAt !== undefined,
    );
    const finished = fromHub((opened) => runStore(opened).list(node)).at(-1);
    expect(finished?.outcome).toBe('accepted');
    expect(finished?.recordedAt !== undefined && finished.recordedAt >= restartedAt).toBe(true);
    expect(finished?.operations.map(({ id, status }) => [id, status])).toEqual([
      [fileOperation, 'completed'],
    ]);
    expect(await declaredFile()).toBe(declaredText);

    // The next scheduled check-in finds everything the Agent keeps holding again.
    const settled = await until(
      'the Hub holds no drift for the Node',
      state,
      (seen) => seen.drift !== undefined && seen.drift.things.length === 0,
    );
    expect(settled.behind).toBeNull();
    expect(fromHub((opened) => lastReports(opened).get(node)?.intervalSeconds)).toBe(
      checkInInterval,
    );
  });

  test('one-run sudo, discovery, refusal and monitoring through the installed programs', async () => {
    const login = await (await theShell()).executor('login');
    const proof = resolvePath(login, '~/.handspike-rig-sudo');
    expect(await login.stat(proof)).toBeNull();
    const recipe = join(checkout, 'layers/base/scripts.yaml');

    const authorized = async (input: string) => {
      const result = await login.run(
        resolvePath(login, '~/.local/bin/handspike'),
        ['apply', '--sudo-stdin', '--yes', '--format', 'json'],
        { input },
      );
      if (!result) {
        throw new Error('The CLI did not start.');
      }
      return result;
    };
    try {
      writeFleet(checkout, rig, node, ['apply']);
      writeFileSync(
        recipe,
        `
plain:
  check: 'test "$EUID" != 0'
  apply: 'exit 3'
`,
      );
      expect((await apply()).code).toBe(0);
      writeFileSync(
        recipe,
        `
discovered:
  check: 'test "$EUID" != 0 || exit 3; test -f .handspike-rig-sudo/discovered'
  apply: 'test "$EUID" != 0 && test "$(sudo -k -A /usr/bin/id -u)" = 0 && touch .handspike-rig-sudo/discovered'
independent:
  check: 'test -d .handspike-rig-sudo'
  apply: 'mkdir .handspike-rig-sudo'
`,
      );
      const first = await apply();
      expect(first.code, first.stderr).toBe(80);
      expect(parsed(applyResultSchema, first).record?.operations.slice(-2)).toMatchObject([
        { reason: 'needs-sudo', status: 'failed' },
        { status: 'completed' },
      ]);
      expect((await login.stat(proof))?.type).toBe('directory');
      expect(await readPlan()).toMatchObject({ plan: { held: [{ needsSudo: 'discovered' }] } });
      const prior = fromHub((db) => runStore(db).list(node).length);
      expect((await apply()).code).toBe(80);
      expect(fromHub((db) => runStore(db).list(node).length)).toBe(prior);
      writeFileSync(
        recipe,
        `${readFileSync(recipe, 'utf8')}
ordinary:
  check: 'test -f .handspike-rig-sudo/ordinary'
  apply: 'touch .handspike-rig-sudo/ordinary'
root:
  elevation: root
  check: 'test "$EUID" = 0 || exit 3; test -f .handspike-rig-sudo/root'
  apply: 'test "$EUID" = 0 && touch .handspike-rig-sudo/root'
managed:
  elevation: root
  checkAs: user
  check: 'test "$EUID" != 0 || exit 3; test -f .handspike-rig-sudo/managed'
  apply: 'test "$EUID" = 0 && touch .handspike-rig-sudo/managed'
commands:
  elevation: sudo
  check: 'test -f .handspike-rig-sudo/commands'
  apply: 'test "$EUID" != 0 && test "$(sudo -k -A /usr/bin/id -u)" = 0 && touch .handspike-rig-sudo/commands'
`,
      );
      const refused = await authorized('invalid-example\n');
      expect(refused.code).toBe(81);
      expect(
        parsed(applyResultSchema, refused).record?.operations.every(
          (op) => op.status === 'skipped' && op.reason === 'sudo-password-refused',
        ),
      ).toBe(true);
      expect(await login.list(proof)).toEqual([]);
      const accepted = await authorized(`${loginOf(rig).password}\n`);
      expect(accepted.code, accepted.stderr).toBe(0);
      expect(await login.list(proof)).toEqual([
        'commands',
        'discovered',
        'managed',
        'ordinary',
        'root',
      ]);
      await until(
        'only the root check lacks authorization',
        state,
        (seen) =>
          seen.drift?.things.some(
            (row) => row.thing === 'scripts.step:root' && row.outcome === 'unchecked',
          ) === true && !seen.drift.things.some((row) => row.thing === 'scripts.step:managed'),
      );
      expect((await apply()).code).toBe(80);
      const repeated = await hubCommand(
        hubBinary,
        home,
        ['node', 'apply', node, '--database', database, '--sudo-stdin', '--yes'],
        `${loginOf(rig).password}\n`,
      );
      expect(repeated.code, repeated.stderr).toBe(0);
      writeFileSync(recipe, '{}\n');
      expect((await apply()).code).toBe(0);
      await until('the withdrawn checks leave no work', state, (seen) => seen.behind === null);
    } finally {
      writeFileSync(recipe, '{}\n');
      await login.remove(proof);
    }
  });

  test('one apply converges tagged files, a shared key and dependent scripts, then reports drift', async () => {
    const login = await (await theShell()).executor('login');
    const root = resolvePath(login, '~/.handspike-rig-tools');
    expect(await login.stat(root)).toBeNull();
    const at = (name: string) => childPath(root, name);
    const read = async (name: string) => {
      const bytes = await login.readFile(at(name));
      if (bytes === null) {
        throw new Error(`missing ${name}`);
      }
      return new TextDecoder().decode(bytes);
    };
    try {
      await login.writeFile(at('obsolete'), 'remove this', 0o600);
      await login.writeFile(at('prefs.json'), '{"plugins":["local"],"other":true}\n', 0o600);
      const scope = join(checkout, 'layers/tag-tools');
      mkdirSync(join(scope, 'files/.handspike-rig-tools'), { recursive: true });
      writeFileSync(join(scope, 'files/.handspike-rig-tools/config'), `version=\${tool.version}\n`);
      writeFileSync(join(scope, 'variables.yaml'), 'tool: {version: "2.1"}\n');
      writeFileSync(join(scope, 'grants.yaml'), '[apply]\n');
      writeFileSync(
        join(scope, 'files.yaml'),
        `
"~/.handspike-rig-tools/config": {mode: "0600", template: true}
"~/.handspike-rig-tools/current": {link: "~/.handspike-rig-tools/config"}
"~/.handspike-rig-tools/obsolete": {state: absent}
`,
      );
      writeFileSync(
        join(scope, 'keys.yaml'),
        `
plugins:
  path: ~/.handspike-rig-tools/prefs.json
  format: json
  key: [plugins]
  hold: contain
  value: [format]
`,
      );
      writeFileSync(
        join(scope, 'scripts.yaml'),
        `
produce:
  needsFacts: ['program:sh']
  inputs:
    VERSION: "\${tool.version}"
  outputs: [location]
  check: |
    file="$HOME/.handspike-rig-tools/version"
    test -f "$file" || exit 1
    printf '%s' "$file" > "$HANDSPIKE_OUTPUTS/location" || exit 3
    current=$(cat "$file") || exit 3
    test "$current" = "$VERSION" || exit 2
  apply: |
    printf '%s' "$VERSION" > "$HOME/.handspike-rig-tools/version"
consume:
  inputs:
    SOURCE: {step: produce, output: location}
  check: |
    view="$HOME/.handspike-rig-tools/view"
    test -f "$view" || exit 1
    cmp -s "$SOURCE" "$view" && exit 0
    exit 2
  apply: |
    cp "$SOURCE" "$HOME/.handspike-rig-tools/view"
`,
      );
      writeFileSync(
        join(checkout, 'fleet/hosts', `${node}.yaml`),
        [
          `name: ${node}`,
          `os: ${rig.kind === 'linux' ? 'debian' : 'darwin'}`,
          `checkInInterval: ${String(checkInInterval)}`,
          'tags: [tools]',
          '',
        ].join('\n'),
      );

      // The Agent learns the new capture scope at a check-in, then reports the existing file.
      await until(
        'the plan includes the explicit removal',
        readPlan,
        (answer) =>
          answer.outcome === 'planned' &&
          answer.plan.held.length === 0 &&
          answer.plan.changes.some(
            (change) =>
              change.action === 'remove' && change.item === '~/.handspike-rig-tools/obsolete',
          ),
      );
      const applied = await cli('apply', '--yes', '--format', 'json');
      expect(applied.code, applied.stderr + applied.stdout).toBe(0);
      const result = parsed(applyResultSchema, applied);
      expect(result.outcome).toBe('ended');
      expect(result.record?.operations.every((op) => op.status === 'completed')).toBe(true);
      expect(await read('config')).toBe('version=2.1\n');
      expect((await login.stat(at('config')))?.mode).toBe(0o600);
      expect(await login.stat(at('current'))).toMatchObject({
        linkTarget: at('config'),
        type: 'symlink',
      });
      expect(await login.stat(at('obsolete'))).toBeNull();
      expect(JSON.parse(await read('prefs.json'))).toEqual({
        other: true,
        plugins: ['local', 'format'],
      });
      expect(await read('view')).toBe('2.1');
      await until(
        'the Hub clears the Node after applying the tools',
        state,
        (seen) => seen.behind === null,
      );
      expect(await readPlan()).toMatchObject({
        outcome: 'planned',
        plan: { cannotApply: [], changes: [], held: [], run: [] },
      });
      await login.writeFile(at('config'), handEdited, 0o600);
      await login.writeFile(at('view'), handEdited, 0o600);
      await until('both the file and the consuming script report drift', state, (seen) => {
        const drift =
          seen.drift?.things.filter((t) => t.outcome === 'drifted').map((t) => t.thing) ?? [];
        return (
          drift.includes('files.file:~/.handspike-rig-tools/config') &&
          drift.includes('scripts.step:consume')
        );
      });
    } finally {
      await login.remove(root);
    }
  });

  test('an inconclusive inspection holds dependent scripts but the Agent still applies an unrelated file', async () => {
    const login = await (await theShell()).executor('login');
    const loop = resolvePath(login, '~/.rig-inventory-loop');
    expect(await login.stat(loop)).toBeNull();
    await login.writeLink(loop, loop);
    try {
      writeFleet(checkout, rig, node, ['apply']);
      const base = join(checkout, 'layers/base');
      writeFileSync(join(base, 'files', declaredPath), 'independent change\n');
      writeFileSync(
        join(base, 'scripts.yaml'),
        `
probe:
  needsFacts: ['writable:~/.rig-inventory-loop/dir']
  check: 'exit 1'
  apply: 'exit 3'
  outputs: [file]
consumer:
  inputs:
    FILE: {step: probe, output: file}
  check: 'exit 1'
  apply: 'exit 3'
`,
      );
      await until(
        'the Agent reports an inconclusive directory check',
        () =>
          fromHub(
            (opened) =>
              readInventory(opened, node)?.inventory.facts['writable:~/.rig-inventory-loop/dir']
                ?.status,
          ),
        (status) => status === 'unknown',
      );
      const answer = await readPlan();
      expect(answer).toMatchObject({
        outcome: 'planned',
        plan: {
          held: [
            { id: 'scripts.step:probe', reason: { fact: 'writable:~/.rig-inventory-loop/dir' } },
            { id: 'scripts.step:consumer', reason: { operation: 'scripts.step:probe' } },
          ],
        },
      });
      const applied = await cli('apply', '--yes', '--format', 'json');
      expect(applied.code, applied.stderr).toBe(75);
      expect(await declaredFile()).toBe('independent change\n');
      expect(
        fromHub((opened) => runStore(opened).list(node))
          .at(-1)
          ?.operations.map((op) => op.id),
      ).not.toContain('scripts.step:probe');
    } finally {
      await login.unlink(loop);
    }
  });
  const ready = async () => {
    const result = await readPlan();
    if (result.outcome !== 'planned') {
      return undefined;
    }
    return result.plan;
  };
  test('a database copied while a procedure ran is held once the procedure went on, and runs nothing of it again', async () => {
    // The steps' files, in a folder of the managed account's home.
    const proof = '"$HOME/.handspike-restore-proof"';
    const file = join(checkout, 'fleet/procedures/restore-proof.yaml');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `stages:
  - name: first
    on: {node: ${node}}
    steps:
      - name: backup
        apply: |
          cd ${proof}
          touch working
          until test -f release; do sleep 1; done
          echo backup >> log
  - name: second
    on: {node: ${node}}
    steps:
      - name: migrate
        apply: |
          cd ${proof}
          echo migrate >> log
`,
    );
    const log = async () => (await guest(`cat ${proof}/log`)).stdout;
    expect((await guest(`rm -rf ${proof}; mkdir ${proof}`)).code).toBe(0);
    try {
      const planned = z.looseObject({ digest: z.string(), warnings: z.array(z.string()) });
      const { digest } = await until(
        'the Node is ready for the procedure',
        async () => {
          const plan = await hubDo('procedure', 'plan', 'restore-proof', '--fleet', checkout);
          expect(plan.code, plan.stderr).toBe(0);
          return parsed(planned, plan);
        },
        ({ warnings }) => warnings.length === 0,
      );
      const running = hubDo('procedure', 'run', 'restore-proof', '--digest', digest);
      await until(
        'the first stage works',
        async () => (await guest(`test -f ${proof}/working`)).code,
        (code) => code === 0,
      );
      // The copy a nightly backup makes while the first stage works.
      const copy = join(scratch, 'during-procedure.db');
      fromHub((opened) => opened.run('VACUUM INTO ?', [copy]));
      expect((await guest(`touch ${proof}/release`)).code).toBe(0);
      const completed = await running;
      expect(completed.code, completed.stderr).toBe(0);
      expect(await log()).toBe('backup\nmigrate\n');

      await theHub().stop();
      for (const suffix of ['', '-wal', '-shm']) {
        rmSync(`${database}${suffix}`, { force: true });
      }
      copyFileSync(copy, database);
      const held = await hubDo('serve', '--listen', `${rigGateway(rig)}:0`);
      expect(held.code).not.toBe(0);
      expect(held.stderr).toContain('restore hold');

      const confirmed = await hubDo('store', 'confirm-restore');
      expect(confirmed.code, confirmed.stderr).toBe(0);
      expect(confirmed.stderr).toContain('Stopped restore-proof');
      expect(confirmed.stderr).toContain('plan every Node again');
      const restartedAt = new Date().toISOString();
      await theHub().start();
      // The Node reports to the restored Hub twice, so whatever the Hub would send has gone out.
      const heardAt = () => fromHub((opened) => lastReports(opened).get(node)?.heardAt ?? '');
      const first = await until('the Node reports again', heardAt, (at) => at > restartedAt);
      await until('the Node reports once more', heardAt, (at) => at > first);
      expect(await log()).toBe('backup\nmigrate\n');
      const status = await hubDo('procedure', 'status', 'restore-proof');
      expect(parsed(z.looseObject({ state: z.string() }), status).state).toBe('stopped');
    } finally {
      rmSync(file);
      await guest(`rm -rf ${proof}`);
    }
  });

  // Opt in on a new disposable Mac for each case. The operator changes this
  // fixture outside the recipe and the whole VM is discarded after the proof.
  test('a database restored from before a revocation is held, and a Hub rebuilt from a copy and its recovery key serves the Node again', async () => {
    // A Hub that cannot open its store, or is held, ends at once instead of listening.
    const serveOnce = () => hubDo('serve', '--listen', `${rigGateway(rig)}:0`);
    const replaceDatabase = (copy: string, files: readonly string[]) => {
      for (const suffix of files) {
        rmSync(`${database}${suffix}`, { force: true });
      }
      copyFileSync(copy, database);
    };
    expect((await cli('state', '--format', 'json')).code).toBe(0);

    // What the fleet's owner keeps: the recovery key, and a copy of the database.
    const recovery = join(scratch, 'recovery.key');
    const exported = await hubDo('store', 'export-key', recovery);
    expect(exported.code, exported.stderr).toBe(0);
    const copy = join(scratch, 'before-revocation.db');
    fromHub((opened) => opened.run('VACUUM INTO ?', [copy]));

    const revoked = await hubDo('node', 'revoke', node);
    expect(revoked.code, revoked.stderr).toBe(0);
    expect((await cli('state', '--format', 'json')).code).not.toBe(0);

    // The copy is restored over the database while the Hub is stopped. The Hub is then held: it
    // does not start, so the Node revoked since the copy reaches no credential check.
    await theHub().stop();
    replaceDatabase(copy, ['', '-wal', '-shm']);
    const heldServe = await serveOnce();
    expect(heldServe.code).not.toBe(0);
    expect(heldServe.stderr).toContain('restore hold');
    expect(heldServe.stderr).toContain(
      'from before a pairing, a revocation, an approved SSH route or work',
    );
    const heldList = await hubDo('node', 'list', '--fleet', checkout);
    expect(heldList.code).not.toBe(0);
    expect(heldList.stderr).toContain('store confirm-restore');

    // Confirming shows the operator that the restored database trusts the Node again.
    const confirmed = await hubDo('store', 'confirm-restore');
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(confirmed.stderr).toContain(`${node}: paired at`);
    await theHub().start();
    expect((await cli('state', '--format', 'json')).code).toBe(0);
    const again = await hubDo('node', 'revoke', node);
    expect(again.code, again.stderr).toBe(0);
    expect((await cli('state', '--format', 'json')).code).not.toBe(0);

    // A Hub rebuilt from the copy alone: no store key file and no trust file beside it.
    await theHub().stop();
    replaceDatabase(copy, ['', '-wal', '-shm', '.store-key', '.trust']);
    const noKey = await serveOnce();
    expect(noKey.code).not.toBe(0);
    expect(noKey.stderr).toContain('store restore-key');
    const restored = await hubDo('store', 'restore-key', recovery);
    expect(restored.code, restored.stderr).toBe(0);
    const rebuiltServe = await serveOnce();
    expect(rebuiltServe.code).not.toBe(0);
    expect(rebuiltServe.stderr).toContain('restore hold');
    const rebuilt = await hubDo('store', 'confirm-restore');
    expect(rebuilt.code, rebuilt.stderr).toBe(0);
    expect(rebuilt.stderr).toContain(`${node}: paired at`);

    // The rebuilt Hub accepts the Node's CLI, and the Hub credential in the copy opens under the
    // recovery key: the Agent accepts it when the Hub calls for a fresh inventory.
    await theHub().start();
    expect((await cli('state', '--format', 'json')).code).toBe(0);
    const inventory = await inspectInventory(true);
    expect(inventory.inventory.collectedAt).toBeDefined();

    // No command printed the store key, and no file but the key files holds it.
    const key = z.object({ key: z.string() }).parse(JSON.parse(readFileSync(recovery, 'utf8'))).key;
    for (const printed of [exported, heldServe, heldList, confirmed, noKey, restored, rebuilt]) {
      expect(printed.stdout + printed.stderr).not.toContain(key);
    }
    expect(readFileSync(theHub().log, 'utf8')).not.toContain(key);
    expect(readFileSync(database).includes(key)).toBe(false);
  });

  const scenario = process.env.HANDSPIKE_BREW_RIG;
  test.runIf(rig.kind === 'macos' && (scenario === 'existing' || scenario === 'fresh'))(
    'Homebrew package convergence',
    async () => {
      const remote = await theShell();
      const login = await remote.executor('login');
      const run = async (account: 'root' | 'login', command: string) => {
        const result = await remote.run(account, command);
        expect(result.code, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const owner = () => run('login', 'stat -f %Su /opt/homebrew');
      const initialOwner = await owner();
      expect(initialOwner).not.toBe(rig.user);
      if (scenario === 'fresh') {
        await run(
          'root',
          'test ! -e /opt/rig-original-brew && mv /opt/homebrew /opt/rig-original-brew',
        );
      }
      writeFleet(checkout, rig, node, ['apply']);
      const recipe = join(checkout, 'layers/base/packages.yaml');
      writeFileSync(recipe, 'items: [{manager: brew, name: hello}]\n');
      await inspectInventory(true);
      const id = 'packages.item:brew:formula:hello';
      if (scenario === 'existing') {
        const blocked = await until(
          'the read-only prefix holds installation',
          ready,
          (p) =>
            p?.held.some(
              (h) =>
                h.id === id &&
                h.reason.kind === 'requires-held' &&
                h.reason.operation === 'packages:brew:write-access',
            ) ?? false,
        );
        expect(blocked?.run.some((r) => r.operation.id === id)).toBe(false);
        expect(await owner()).toBe(initialOwner);
        // Only the disposable rig operator grants access. Preserve the base image owner.
        await run('root', 'chmod -R g+rwX /opt/homebrew');
        await inspectInventory(true);
        await until(
          'the managed account can install without sudo',
          ready,
          (p) => p?.run.some((r) => r.operation.id === id && !r.needsSudo) ?? false,
        );
        const applied = await apply();
        expect(applied.code, applied.stdout + applied.stderr).toBe(0);
        expect(await owner()).toBe(initialOwner);
      } else {
        await until(
          'the default Homebrew setup needs authorization',
          ready,
          (p) =>
            p?.held.some(
              (h) => h.id === 'scripts.step:packages.homebrew' && h.needsSudo === 'declared',
            ) ?? false,
        );
        const applied = await login.run(
          resolvePath(login, '~/.local/bin/handspike'),
          ['apply', '--yes', '--sudo-stdin', '--format', 'json'],
          { input: `${loginOf(rig).password}\n` },
        );
        expect(applied?.code, applied?.stdout).toBe(0);
        // Bring back one real, older keg from the pinned image as undeclared software.
        await run('login', 'cp -R /opt/rig-original-brew/Cellar/aws-c-auth /opt/homebrew/Cellar/');
      }
      expect(await run('login', '/opt/homebrew/bin/brew list --versions hello')).toMatch(
        /^hello /u,
      );
      const reported = await until(
        'the Hub reports installation and outdated unmanaged software',
        state,
        (s) =>
          Boolean(
            s.packages?.rows.some(
              (row) => row.name === 'hello' && row.installedByHandspike && row.declared,
            ),
          ) && Boolean(s.packages?.rows.some((row) => row.outdated && !row.declared)),
        180_000,
      );
      expect(reported.packages?.otherOwner).toBe(scenario === 'existing');
      await until(
        'a second plan has nothing left',
        ready,
        (p) => p?.run.length === 0 && p.held.length === 0,
      );
      if (scenario === 'existing') {
        // The pinned image carries this older keg. Use the named channel through
        // planning and upgrade, and check both the version and the second plan.
        const channel = 'python@3.14';
        writeFileSync(
          recipe,
          `items: [{manager: brew, name: hello}, {manager: brew, name: ${channel}, version: latest}]\n`,
        );
        const eligible = await until(
          'the named channel has a candidate',
          state,
          (s) =>
            s.packages?.rows.some(
              (r) =>
                r.name === channel && r.declared && r.outdated && r.update?.status === 'eligible',
            ) ?? false,
          180_000,
        );
        const row = eligible.packages?.rows.find((r) => r.name === channel);
        expect(row?.candidate).toMatch(/^3\.14\./u);
        const channelId = `packages.item:brew:formula:${channel}`;
        await until(
          'the named channel is planned',
          ready,
          (p) => p?.run.some((r) => r.operation.id === channelId) ?? false,
        );
        const upgraded = await apply();
        expect(upgraded.code, upgraded.stdout + upgraded.stderr).toBe(0);
        const installed = await run('login', '/opt/homebrew/bin/brew list --versions python@3.14');
        expect(installed.split(/\s+/u)).toContain(row?.candidate);
        await until(
          'the channel is settled',
          ready,
          (p) => p?.run.length === 0 && p.held.length === 0,
        );
      }
      writeFileSync(recipe, 'items: []\n');
      await until('the withdrawal is visible', state, (s) =>
        Boolean(s.packages?.rows.some((row) => row.name === 'hello' && !row.declared)),
      );
      const retired = await apply();
      expect(retired.code, retired.stdout + retired.stderr).toBe(0);
      expect(await run('login', '/opt/homebrew/bin/brew list --versions hello')).toMatch(
        /^hello /u,
      );
    },
  );
});
