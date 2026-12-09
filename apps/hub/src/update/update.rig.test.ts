import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { healthPath } from '@handspike/api/paths.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

import Package from '../../package.json' with { type: 'json' };
import type { DeclarationJson } from '../adoption/declaration.js';
import { openExistingDatabase } from '../database/open.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import {
  loginOf,
  openRigShell,
  rigBuilds,
  rigCleanupScript,
  rigGateway,
  rigKinds,
  rigMachine,
  rigTarget,
} from '../ssh/rig.js';
import type { RigScriptResult, RigShell } from '../ssh/rig.js';

// The Hub brings a rig machine's Agent and CLI to its version (ADR-0040, ADR-0041), with the test
// rig (ssh/rig.ts) running and HANDSPIKE_RIG=1. The compiled Hub at the checkout's version makes
// the machine a Node and places its CLI through the update call; the compiled Hub at the next
// version, on the same database, brings both programs to it through the update call and a restart
// (step 1); then, with the Agent's service stopped so that no update call reaches it, `node update`
// brings the Node back through the reinstall over SSH (step 2). The tests of a machine run in
// order, each from where the one before left it, and the file removes what it made when it ends.
// Run the rig test files one at a time.

vi.setConfig({ hookTimeout: 900_000, testTimeout: 900_000 });

/** The version after the checkout's, which the second Hub and its builds are at. */
const nextVersion = (() => {
  const [major = '0', minor = '0', patch = '0'] = Package.version.split(/[.+-]/u);
  return `${major}.${minor}.${String(Number(patch) + 1)}`;
})();

const older = rigBuilds();
const newer = rigBuilds(nextVersion);
afterAll(() => {
  older.remove();
  newer.remove();
});

// The SHA-256 of a binary, compared in place of its bytes, which a deep comparison walks slowly.
const sha256 = (bytes: Uint8Array | null): string | null =>
  bytes === null ? null : new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

/** Polls `read` until `holds`, failing after `timeoutMs` with the last value read. */
async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  holds: (value: T) => boolean,
  timeoutMs = 300_000,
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

/** The environment of the Hub's processes: a plain PATH, where `ssh` is, and a scratch home. */
const hubEnv = (home: string, database: string): Record<string, string> => ({
  HANDSPIKE_HUB_DATABASE: database,
  HOME: home,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
});

/** Runs the compiled Hub once with `args`, and answers how it ended. */
async function hubCommand(
  binary: string,
  env: Record<string, string>,
  args: string[],
): Promise<RigScriptResult> {
  const child = Bun.spawn([binary, ...args], {
    env,
    stderr: 'pipe',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stderr, stdout };
}

const nodeUpdateResultSchema = z.object({
  attempts: z.array(z.object({ outcome: z.string().nullable(), step: z.number() })),
  state: z.string().nullable(),
  version: z.string(),
});

describe.each(rigKinds.map((kind) => [kind, rigMachine(kind)] as const))('on %s', (_kind, rig) => {
  if (rig === undefined) {
    test.skip('the rig runs no such machine', () => {});
    return;
  }
  const node = nodeIdentitySchema.parse(`rig-${rig.kind}`);
  const target = rigTarget(rig);
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, `update-rig-${rig.kind}-`));
  const home = join(scratch, 'home');
  const database = join(scratch, 'state', 'hub.db');
  const gateway = rigGateway(rig);
  const port = (() => {
    const probe = Bun.serve({ fetch: () => new Response(), hostname: gateway, port: 0 });
    const free = probe.port ?? 0;
    void probe.stop(true);
    return free;
  })();
  const origin = `http://${gateway}:${String(port)}`;
  const log = join(scratch, 'hub.log');
  let hub: ReturnType<typeof Bun.spawn> | undefined;
  let shell: RigShell | undefined;

  const fromHub = <T>(read: (opened: ReturnType<typeof openExistingDatabase>) => T): T => {
    const opened = openExistingDatabase(database);
    try {
      return read(opened);
    } finally {
      opened.close();
    }
  };

  /** Serves the compiled Hub `binary` over the database, with the builds folder `builds`. */
  const startHub = async (binary: string, builds: string): Promise<void> => {
    const out = openSync(log, 'a');
    try {
      hub = Bun.spawn(
        [binary, 'serve', '--listen', `${gateway}:${String(port)}`, '--builds', builds],
        { env: hubEnv(home, database), stderr: out, stdin: 'ignore', stdout: out },
      );
    } finally {
      closeSync(out);
    }
    await until(
      'the Hub answers its health check',
      async () => {
        try {
          return (await fetch(`${origin}${healthPath}`)).ok;
        } catch {
          return false;
        }
      },
      (up) => up,
      30_000,
    );
  };

  const stopHub = async (): Promise<void> => {
    const stopping = hub;
    hub = undefined;
    stopping?.kill('SIGTERM');
    await stopping?.exited;
  };

  /** The bytes of a file in the managed account's home on the machine. */
  const onMachine = async (path: string): Promise<Uint8Array | null> => {
    if (shell === undefined) {
      throw new Error('The connection to the machine was not opened.');
    }
    const login = await shell.executor('login');
    return login.readFile(resolvePath(login, path));
  };

  beforeAll(async () => {
    await Promise.all([
      older.build('darwin-arm64', 'hub'),
      older.build(target, 'agent'),
      older.build(target, 'cli'),
      newer.build('darwin-arm64', 'hub'),
      newer.build(target, 'agent'),
      newer.build(target, 'cli'),
    ]);
    mkdirSync(home, { recursive: true });
    shell = await openRigShell({ builds: older, folder: scratch, rig });
  });

  afterAll(async () => {
    try {
      try {
        if (shell !== undefined) {
          await shell.run('root', rigCleanupScript(rig));
          await shell.close();
        }
      } finally {
        await stopHub();
      }
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  test('the Hub at the checkout’s version makes the machine a Node and places its CLI', async () => {
    await startHub(await older.build('darwin-arm64', 'hub'), older.folder());
    const declaration = join(scratch, 'declaration.json');
    writeFileSync(
      declaration,
      JSON.stringify({
        account: rig.user,
        address: rig.address,
        bootstrap: loginOf(rig),
        host_keys: rig.hostKeys,
        hub_url: origin,
        node,
        port: rig.port,
        system: rig.kind,
      } satisfies DeclarationJson),
      { mode: 0o600 },
    );
    const adopted = await hubCommand(
      await older.build('darwin-arm64', 'hub'),
      hubEnv(home, database),
      ['node', 'adopt', '--declaration', declaration, '--builds', older.folder()],
    );
    expect(adopted.code, `${adopted.stderr}\n${readFileSync(log, 'utf8')}`).toBe(0);
    await until(
      'the Hub places the CLI at its version',
      () => fromHub((opened) => updateStore(opened).get(node)),
      (seen) => seen?.state === 'current' && seen.version === Package.version,
    );
    expect(sha256(await onMachine('~/.local/bin/handspike'))).toBe(
      sha256(await Bun.file(await older.build(target, 'cli')).bytes()),
    );
  });

  test('the Hub at the next version brings the Agent and the CLI to it through the update call', async () => {
    await stopHub();
    await startHub(await newer.build('darwin-arm64', 'hub'), newer.folder());
    const update = await until(
      `the Hub brings ${node} to ${nextVersion}`,
      () => fromHub((opened) => updateStore(opened).get(node)),
      (seen) => seen?.state === 'current' && seen.version === nextVersion,
    );
    expect(update?.version).toBe(nextVersion);
    const attempts = fromHub((opened) => updateStore(opened).attempts(node)).filter(
      (each) => each.version === nextVersion,
    );
    expect(attempts.map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'succeeded']]);
    const report = fromHub((opened) => lastReports(opened).get(node));
    expect(report?.versions).toEqual({ agent: nextVersion, cli: nextVersion });
    expect(sha256(await onMachine('~/.local/bin/handspike-agent'))).toBe(
      sha256(await Bun.file(await newer.build(target, 'agent')).bytes()),
    );
  });

  test('with the Agent stopped, node update brings it back through the reinstall over SSH', async () => {
    const stop =
      rig.kind === 'linux'
        ? `sudo -u ${rig.user} XDG_RUNTIME_DIR=/run/user/$(id -u ${rig.user}) systemctl --user stop dev.handspike.agent.service`
        : 'launchctl bootout system/dev.handspike.agent';
    const stopped = await (shell as RigShell).run('root', stop);
    expect(stopped.code, stopped.stderr).toBe(0);
    const ran = await hubCommand(await newer.build('darwin-arm64', 'hub'), hubEnv(home, database), [
      'node',
      'update',
      node,
      '--builds',
      newer.folder(),
      '--update-call-bound',
      '20',
    ]);
    expect(ran.code, `${ran.stderr}\n${readFileSync(log, 'utf8')}`).toBe(0);
    const result = nodeUpdateResultSchema.parse(JSON.parse(ran.stdout));
    expect(result.attempts.map((each) => [each.step, each.outcome])).toEqual([
      [1, 'unreached'],
      [2, 'succeeded'],
    ]);
    expect(result).toMatchObject({ state: 'current', version: nextVersion });
  });
});
