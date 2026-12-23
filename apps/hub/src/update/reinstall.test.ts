import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import {
  logIdentitySchema,
  newAttemptIdentity,
  newInstanceIdentity,
  newRunIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import type { RunResult } from '@handspike/engine/executor/executor.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { pairingProof } from '@handspike/engine/formulas/adoption/pairing.js';
import { label } from '@handspike/engine/formulas/adoption/service.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { machineLockName } from '../adoption/adopt.js';
import { adoptionFormulas } from '../adoption/formulas.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { updateStore } from '../database/updates.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import type { SshAccount, SshConnect } from '../ssh/connection.js';
import { SshConnectionError } from '../ssh/errors.js';
import { knownHostsLines, knownHostsName } from '../ssh/known-hosts.js';
import { hubBuilds } from './builds.js';
import { sshReinstall } from './reinstall.js';
import type { ReinstallContext } from './reinstall.js';
import { updateRunner } from './runner.js';

// The reinstall over SSH through a stand-in SSH connection whose executors act on a
// scratch folder: the binaries are copied by the real `handspike.binary`, the service is stopped by
// the real `agent.stopped` against a scripted service manager, the attempt is recorded by the real
// `agent.expected-attempt` against a scripted Agent. On Linux `agent.service` only starts it.

const nodeA = nodeIdentitySchema.parse('node-a');
const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMachineKey';
const ok = (stdout = ''): RunResult => ({ code: 0, stderr: '', stdout });

/** The account an executor acts as, given the account the Hub logged in as. */
function actingAccount(as: SshAccount, login: string): string {
  if (typeof as === 'object') {
    return as.account;
  }
  return as === 'login' ? login : 'root';
}

function harness(
  options: {
    connect?: SshConnect;
    routed?: boolean;
    target?: 'darwin-arm64' | 'linux-x64';
    /** The account the Hub logs in as: its own under the server pattern, or the managed one. */
    login?: string;
  } = {},
) {
  const scratch = makeScratchDirectory('reinstall-');
  const database = openDatabase(join(scratch, 'hub.db'));
  const home = join(scratch, 'home');
  const state = join(home, '.local/state/handspike-agent/state');
  mkdirSync(state, { recursive: true });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  mkdirSync(join(scratch, 'builds', '0.5.2'), { recursive: true });
  const target = options.target ?? 'linux-x64';
  writeFileSync(join(scratch, 'builds', '0.5.2', `handspike-agent-${target}`), 'agent 0.5.2');
  writeFileSync(join(scratch, 'builds', '0.5.2', `handspike-${target}`), 'cli 0.5.2');
  // Root's checked copy of the Hub's Agent build on the machine, which the transport installs.
  const installed = join(scratch, 'libexec', 'handspike-agent');
  mkdirSync(join(scratch, 'libexec'));
  writeFileSync(installed, 'agent 0.5.2');
  const world = {
    actedAs: [] as string[],
    events: [] as string[],
    listen: undefined as unknown,
    logins: [] as { account: string; copy: string }[],
    running: target === 'linux-x64',
  };

  // The pairing that the Agent on the machine holds.
  const paired = pairForTest(database, nodeA, '2026-12-09T12:00:00.000Z');
  const programs = scriptedExecutor(home, {
    [join(home, '.local/bin/handspike-agent')]: (args) => {
      if (world.running) {
        return { code: 75, stderr: 'The state folder is held by a running Agent.', stdout: '' };
      }
      world.events.push(`expect-attempt ${args[1] ?? ''}`);
      writeFileSync(
        join(args[3] ?? '', 'update.json'),
        JSON.stringify({ completed: [], expected: { attempt: args[1], version: '0.5.2' } }),
      );
      return ok();
    },
    id: () => ok('1001\n'),
    launchctl: () => ({
      code: 125,
      stderr: 'Domain does not support specified action',
      stdout: '',
    }),
    plutil: () => ok(readFileSync(join(home, 'Library/LaunchAgents', `${label}.plist`), 'utf8')),
    systemctl: (args) => {
      if (args[1] === 'stop') {
        world.running = false;
        world.events.push('stop');
        return ok();
      }
      return world.running ? ok('active\n') : { code: 3, stderr: '', stdout: 'inactive\n' };
    },
  });
  const managed = {
    ...programs,
    pairingProof: async (_state: string, challenge: string) =>
      pairingProof(challenge, nodeA, {
        agentCredentialSha256: credentialHash(paired.agentCredential),
        hubCredentialSha256: paired.hubCredentialSha256,
      }),
  };
  const root = scriptedExecutor(join(scratch, 'root'));
  const connect: SshConnect = async (_machine, login, connectOptions) => {
    const copy = connectOptions.copy ?? 'root';
    world.logins.push({ account: login.account, copy });
    return {
      close: async () => {},
      copy,
      executor: async (as) => {
        const account = actingAccount(as, login.account);
        world.actedAs.push(account);
        return account === 'user' ? managed : root;
      },
      installed,
      target,
    };
  };

  const service = adoptionFormulas.get('agent.service') as Formula;
  const formulas = new Map(adoptionFormulas);
  formulas.set('agent.service', {
    ...service,
    apply: async (_context, inputs) => {
      world.listen = (inputs as { listen?: unknown }).listen;
      world.running = true;
      world.events.push('start');
      return { detail: 'started', ok: true };
    },
    check: (_inputs, found) =>
      typeof found === 'object' && found !== null && 'running' in found && found.running === true,
    probe: async () => ({ found: { running: world.running }, known: true }),
  });

  const knownHostsFile = join(scratch, 'known_hosts');
  writeFileSync(knownHostsFile, '');
  if (options.routed !== false) {
    const routes = sshRoutes(database);
    routes.record(
      nodeA,
      { account: options.login ?? 'handspike', address: '192.0.2.10', port: 22 },
      '2026-12-09T12:00:00.000Z',
    );
    routes.recordManagedAccount(nodeA, 'user');
  }
  let clock = 0;
  const context: ReinstallContext = {
    adoptionLocks: join(scratch, 'adoption'),
    builds: hubBuilds(join(scratch, 'builds'), '0.5.2'),
    connect: options.connect ?? connect,
    connectionsFolder: join(scratch, 'ssh', 'c'),
    database,
    formulas: target === 'darwin-arm64' ? adoptionFormulas : formulas,
    hubKey: async () => ({ keyFile: join(scratch, 'ssh', 'id_ed25519'), publicKey: 'key' }),
    knownHostsFile,
    now: () => new Date(Date.UTC(2026, 11, 9, 12) + clock++ * 1000).toISOString(),
    version: '0.5.2',
  };
  const pin = async () =>
    appendFile(knownHostsFile, knownHostsLines(knownHostsName('192.0.2.10', 22), [hostKey]));
  return { context, database, home, pin, state, world };
}

test('the reinstall places both binaries, stops the Agent, records the attempt, and starts it', async () => {
  const h = harness();
  await h.pin();
  const attempt = newAttemptIdentity();
  const result = await sshReinstall(h.context)(nodeA, attempt, new AbortController().signal);
  expect(result).toEqual({ kind: 'placed' });
  expect(h.world.events).toEqual(['stop', `expect-attempt ${attempt}`, 'start']);
  expect(readFileSync(join(h.home, '.local/bin/handspike-agent'), 'utf8')).toBe('agent 0.5.2');
  expect(readFileSync(join(h.home, '.local/bin/handspike'), 'utf8')).toBe('cli 0.5.2');
  expect(JSON.parse(readFileSync(join(h.state, 'update.json'), 'utf8'))).toMatchObject({
    expected: { attempt },
  });
  // The staged copy of the CLI is gone, and the Hub learned the machine's target.
  expect(managedFiles(h.home)).toEqual(['handspike', 'handspike-agent']);
  expect(updateStore(h.database).target(nodeA)).toMatchObject({
    source: 'ssh',
    target: 'linux-x64',
  });
  const [run] = hubRunStore(h.database).list(nodeA);
  expect(run?.operations.map((each) => [each.operation, each.status])).toEqual([
    ['handspike.binary:~/.local/bin/handspike-agent', 'completed'],
    ['handspike.binary:~/.local/bin/handspike', 'completed'],
    ['agent.stopped:user', 'completed'],
    [`agent.expected-attempt:${attempt}`, 'completed'],
    ['agent.service:user', 'completed'],
  ]);
});

test('a Node that is one account is reinstalled through its own login and its own copy of the executor, never as root', async () => {
  const h = harness({ login: 'user' });
  await h.pin();
  const attempt = newAttemptIdentity();
  const result = await sshReinstall(h.context)(nodeA, attempt, new AbortController().signal);
  expect(result).toEqual({ kind: 'placed' });
  expect(h.world.logins).toEqual([{ account: 'user', copy: 'login' }]);
  expect(new Set(h.world.actedAs)).toEqual(new Set(['user']));
  expect(h.world.events).toEqual(['stop', `expect-attempt ${attempt}`, 'start']);
});

test('a macOS reinstall without a desktop session leaves the Agent offline until login', async () => {
  const h = harness({ login: 'user', target: 'darwin-arm64' });
  await h.pin();
  const folder = join(h.home, 'Library/LaunchAgents');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `${label}.plist`),
    JSON.stringify({
      EnvironmentVariables: {
        HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
        HANDSPIKE_AGENT_STATE: h.state,
      },
      ProgramArguments: [join(h.home, '.local/bin/handspike-agent'), 'serve'],
    }),
  );
  const attempt = newAttemptIdentity();
  const result = await sshReinstall(h.context)(nodeA, attempt, new AbortController().signal);
  expect(result).toMatchObject({
    detail: expect.stringContaining('next login'),
    kind: 'unreached',
  });
  expect(h.world.events).toEqual([`expect-attempt ${attempt}`]);
  expect(managedFiles(h.home)).toEqual(['handspike', 'handspike-agent']);
});

test('under the server pattern the reinstall logs in as the Hub’s account and runs root’s copy', async () => {
  const h = harness();
  await h.pin();
  await sshReinstall(h.context)(nodeA, newAttemptIdentity(), new AbortController().signal);
  expect(h.world.logins).toEqual([{ account: 'handspike', copy: 'root' }]);
});

test.each([
  ['127.0.0.1:7500', '127.0.0.1:7500'],
  ['127.0.0.2:7500', '127.0.0.2:7500'],
  ['[::1]:7421', '[::1]:7421'],
  ['localhost:7500', 'localhost:7500'],
  // A unit installed before the Agent took only a loopback address, which it now refuses.
  ['192.0.2.10:7500', '127.0.0.1:7500'],
  ['0.0.0.0:7421', '127.0.0.1:7421'],
  ['[::]:7500', '127.0.0.1:7500'],
  ['node-a.example.com:7500', '127.0.0.1:7500'],
  ['no-port', '127.0.0.1:7421'],
  [undefined, '127.0.0.1:7421'],
])(
  'an Agent whose installed unit listens at %s is started again listening at %s',
  async (installed, listen) => {
    const h = harness();
    await h.pin();
    if (installed !== undefined) {
      const folder = join(h.home, '.config/systemd/user');
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, `${label}.service`),
        [
          '[Service]',
          `ExecStart="${join(h.home, '.local/bin/handspike-agent')}" "serve"`,
          `Environment="HANDSPIKE_AGENT_LISTEN=${installed}"`,
          `Environment="HANDSPIKE_AGENT_STATE=${h.state}"`,
          '',
        ].join('\n'),
      );
    }
    const attempt = newAttemptIdentity();
    const result = await sshReinstall(h.context)(nodeA, attempt, new AbortController().signal);
    expect(result).toEqual({ kind: 'placed' });
    expect(h.world.listen).toBe(listen);
    expect(h.world.running).toBe(true);
  },
);

test('a Node to pair again gets no reinstall', async () => {
  const h = harness();
  await h.pin();
  hubCredentials(h.database).remove(nodeA);
  const result = await sshReinstall(h.context)(
    nodeA,
    newAttemptIdentity(),
    new AbortController().signal,
  );
  expect(result).toMatchObject({ detail: expect.stringContaining('pair'), kind: 'failed' });
  expect(h.world.events).toEqual([]);
});

function managedFiles(home: string): string[] {
  return readdirSync(join(home, '.local/bin')).toSorted();
}

test('without a route, a managed account, or a pinned key, the reinstall fails before it connects', async () => {
  let connected = 0;
  const counting: SshConnect = async () => {
    connected += 1;
    throw new Error('connected');
  };
  const unrouted = harness({ connect: counting, routed: false });
  expect(
    await sshReinstall(unrouted.context)(nodeA, newAttemptIdentity(), new AbortController().signal),
  ).toMatchObject({ detail: expect.stringContaining('no SSH route'), kind: 'failed' });
  const unpinned = harness({ connect: counting });
  expect(
    await sshReinstall(unpinned.context)(nodeA, newAttemptIdentity(), new AbortController().signal),
  ).toMatchObject({ detail: expect.stringContaining('pinned no host key'), kind: 'failed' });
  expect(connected).toBe(0);
});

test('a machine ssh cannot reach is unreached; a refused login is a failure', async () => {
  const unreachable = harness({
    connect: async () => {
      throw new SshConnectionError('ssh could not connect to 192.0.2.10: Connection timed out');
    },
  });
  await unreachable.pin();
  expect(
    await sshReinstall(unreachable.context)(
      nodeA,
      newAttemptIdentity(),
      new AbortController().signal,
    ),
  ).toMatchObject({ kind: 'unreached' });
  const refused = harness({
    connect: async () => {
      throw new Error('192.0.2.10 refused the login of handspike: Permission denied');
    },
  });
  await refused.pin();
  expect(
    await sshReinstall(refused.context)(nodeA, newAttemptIdentity(), new AbortController().signal),
  ).toMatchObject({ detail: expect.stringContaining('Permission denied'), kind: 'failed' });
});

test('a machine that does not prove the current pairing is left as it is, and counts as unreached', async () => {
  const h = harness();
  await h.pin();
  // Another machine holds the pairing now, and the route still leads to this one.
  pairForTest(h.database, nodeA, '2026-12-09T12:30:00.000Z');
  const result = await sshReinstall(h.context)(
    nodeA,
    newAttemptIdentity(),
    new AbortController().signal,
  );
  expect(result).toEqual({
    detail:
      'The machine at 192.0.2.10:22 did not prove the current pairing of node-a, so the Hub did not replace its programs or touch its Agent.',
    kind: 'unreached',
  });
  expect(h.world.events).toEqual([]);
  expect(managedFiles(h.home)).toEqual([]);
  expect(updateStore(h.database).target(nodeA)).toBeUndefined();
  expect(hubRunStore(h.database).list(nodeA)).toEqual([]);
});

test.each([
  ['reported and went away', 'schedule', true],
  ['reported and went away', 'operator', true],
  ['has not reported', 'operator', false],
] as const)(
  'when the new machine %s, a step 2 of cause %s leaves the machine it replaced alone, and the new Agent is updated on its return',
  async (_what, cause, reported) => {
    const h = harness();
    await h.pin();
    const start = Date.UTC(2026, 11, 9, 13);
    let clock = 0;
    let open = false;
    const now = () => new Date(start + clock).toISOString();
    const report = () =>
      reportRecorder(h.database, now)(
        nodeA,
        reportSchema.parse({
          completedAttempts: [],
          entries: [],
          formulas: [],
          instance: newInstanceIdentity(),
          intervalSeconds: 900,
          log: {
            createdAt: now(),
            identity: logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d'),
            origin: { kind: 'first-start' },
          },
          versions: { agent: '0.4.0', cli: '0.4.0', target: 'linux-x64' },
        }),
      );
    pairForTest(h.database, nodeA, now());
    clock += 1000;
    if (reported) {
      report();
    }
    const wait = async (ms: number) => {
      clock += ms;
    };
    const calls = scriptedCalls({
      agentVersion: () => (open ? '0.4.0' : undefined),
      answer: () => ({ kind: 'no-answer', reason: 'It closed.' }),
      open: () => open,
      version: '0.5.2',
      wait,
    });
    const runner = updateRunner({
      builds: h.context.builds,
      calls,
      clock: () => clock,
      database: h.database,
      now,
      pushLocks: join(h.home, '../push'),
      reinstall: sshReinstall(h.context),
      sleep: wait,
      updateLocks: join(h.home, '../update'),
      version: '0.5.2',
    });
    expect(await runner.bring(nodeA, cause)).toMatchObject({
      failures: [expect.any(String), expect.stringContaining('did not prove the current pairing')],
      kind: 'offline',
    });
    const updates = updateStore(h.database);
    expect(updates.get(nodeA)?.state).toBe('offline');
    expect(h.world.events).toEqual([]);
    expect(managedFiles(h.home)).toEqual([]);
    expect(updates.target(nodeA)?.source).toBe(reported ? 'report' : undefined);

    open = true;
    clock += 1000;
    report();
    await runner.bring(nodeA, 'report');
    expect(calls.sent.some(({ name }) => name === 'update')).toBe(true);
  },
);

test('a binary that cannot be placed leaves the Agent running and fails the reinstall', async () => {
  const h = harness();
  await h.pin();
  writeFileSync(join(h.home, '..', 'libexec', 'handspike-agent'), 'not the build');
  const result = await sshReinstall(h.context)(
    nodeA,
    newAttemptIdentity(),
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    detail: expect.stringContaining('handspike.binary'),
    kind: 'failed',
  });
  expect(h.world.events).toEqual([]);
  expect(h.world.running).toBe(true);
});

test('a revoked Node gets no reinstall', async () => {
  const h = harness();
  await h.pin();
  nodeCredentials(h.database).revoke(nodeA, '2026-12-09T12:30:00.000Z');
  const result = await sshReinstall(h.context)(
    nodeA,
    newAttemptIdentity(),
    new AbortController().signal,
  );
  expect(result).toMatchObject({ detail: expect.stringContaining('revoked'), kind: 'failed' });
  expect(h.world.events).toEqual([]);
  expect(hubRunStore(h.database).list(nodeA)).toEqual([]);
});

test('an adoption of the Node or its machine under way holds the reinstall back, and keeps its run', async () => {
  const h = harness();
  await h.pin();
  // An adoption in another process: its run is recorded with an operation working.
  const store = hubRunStore(h.database);
  const adoption = newRunIdentity();
  const binary = adoptionFormulas.get('handspike.binary') as Formula;
  store.record(
    nodeA,
    adoption,
    [
      {
        account: 'user',
        attended: false,
        barrier: false,
        formula: 'handspike.binary',
        formulaVersion: binary.version,
        login: 'hub',
        operation: 'handspike.binary:~/.local/bin/handspike-agent',
        requires: [],
      },
    ],
    '2026-12-09T12:00:00.000Z',
  );
  store.working(
    adoption,
    'handspike.binary:~/.local/bin/handspike-agent',
    '2026-12-09T12:00:01.000Z',
  );
  mkdirSync(h.context.adoptionLocks, { recursive: true });
  for (const name of ['node-a.lock', machineLockName('192.0.2.10', 22)]) {
    const lock = takeExclusiveLock(join(h.context.adoptionLocks, name));
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each lock after the last.
      const result = await sshReinstall(h.context)(
        nodeA,
        newAttemptIdentity(),
        new AbortController().signal,
      );
      expect(result).toMatchObject({
        detail: expect.stringContaining('adoption'),
        kind: 'failed',
      });
    } finally {
      lock?.release();
    }
  }
  expect(h.world.events).toEqual([]);
  expect(store.list(nodeA).map((each) => [each.run, each.endedAt])).toEqual([
    [adoption, undefined],
  ]);
  expect(store.get(adoption)?.operations[0]?.status).toBe('working');
});
