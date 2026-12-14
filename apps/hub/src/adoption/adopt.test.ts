import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunResult } from '@handspike/engine/executor/executor.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { readAgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { sshRoutes } from '../database/ssh-routes.js';
import type { SshAccount, SshConnect } from '../ssh/connection.js';
import { knownHostsLines, knownHostsName } from '../ssh/known-hosts.js';
import { storeKeyPath } from '../store/key-file.js';
import { trustFilePath } from '../store/trust-file.js';
import { hubBuilds } from '../update/builds.js';
import { adopt, AdoptionRefusedError } from './adopt.js';
import type { AdoptionContext } from './adopt.js';
import type { Declaration } from './declaration.js';
import { adoptionFormulas } from './formulas.js';

// Adoption through a fake SSH connection whose executors act on a scratch folder, with the access
// and install formulas made to hold at once, so what is tested is how the Hub pairs the Agent, and
// how it records the machine's route: the real `agent.stopped` and `agent.pairing` run against a
// scripted Agent, and `agent.service` only starts it.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const agentOrigin = 'http://192.0.2.10:7421';

const ok = (stdout = ''): RunResult => ({ code: 0, stderr: '', stdout });

/**
 * What the machine's Agent does: whether it runs, whether `pair` fails, and what happened; whether
 * the account has a desktop session; and how the Hub logged in and which accounts it acted as.
 */
type World = {
  inspections: { login: string; checks: readonly string[]; priorExecutors: number }[];
  running: boolean;
  pairFails: boolean;
  events: string[];
  opened: number;
  closed: number;
  session: boolean;
  logins: { account: string; credential: 'password' | 'key'; copy: string }[];
  target: 'linux-x64' | 'darwin-arm64';
  actedAs: string[];
};

/** A formula that holds without touching the machine, as the access and install ones do here. */
function holds(formula: Formula): Formula {
  return {
    ...formula,
    apply: async () => ({ detail: 'nothing to do', ok: true }),
    check: () => true,
    probe: async () => ({ found: {}, known: true }),
  };
}

/** The machine the tests adopt, declared as `node`, under the server pattern. */
const declaration = (node = nodeA): Declaration => ({
  account: 'user',
  address: '192.0.2.10',
  agentPort: 7421,
  bootstrap: { account: 'admin', password: 'bootstrap-password' },
  hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMachineKey'],
  hubOrigin: 'http://hub.example.com:7420',
  node,
  port: 22,
  serverPattern: true,
  system: 'linux',
});

/** The same machine as one account, with no pattern: the Hub logs in as `user` alone. */
const accountOnly = (node = nodeA, system: Declaration['system'] = 'linux'): Declaration => ({
  ...declaration(node),
  bootstrap: { account: 'user', password: 'bootstrap-password' },
  serverPattern: false,
  system,
});

/** The account an executor acts as, given the account the Hub logged in as. */
function actingAccount(as: SshAccount, login: string): string {
  if (typeof as === 'object') {
    return as.account;
  }
  return as === 'login' ? login : 'root';
}

function harness(options: { connect?: SshConnect } = {}) {
  const scratch = makeScratchDirectory('adopt-');
  const database = openDatabase(join(scratch, 'hub.db'));
  const home = join(scratch, 'home');
  const state = join(home, '.local/state/handspike-agent/state');
  const world: World = {
    actedAs: [],
    closed: 0,
    events: [],
    inspections: [],
    logins: [],
    opened: 0,
    pairFails: false,
    running: true,
    session: true,
    target: 'linux-x64',
  };
  mkdirSync(join(scratch, 'builds', '0.0.0'), { recursive: true });
  writeFileSync(join(scratch, 'builds', '0.0.0', 'handspike-agent-linux-x64'), 'agent build');
  writeFileSync(join(scratch, 'builds', '0.0.0', 'handspike-agent-darwin-arm64'), 'agent build');

  const managed = scriptedExecutor(home, {
    [join(home, '.local/bin/handspike-agent')]: (args, run) => {
      if (world.running) {
        return { code: 75, stderr: 'The Agent is running; stop it, then pair it.', stdout: '' };
      }
      if (world.pairFails) {
        return { code: 1, stderr: 'could not write the store', stdout: '' };
      }
      const { cli_credential: _cli, ...stored } = JSON.parse(run?.input ?? '{}') as Record<
        string,
        string
      >;
      mkdirSync(args[2] ?? '', { recursive: true });
      writeFileSync(join(args[2] ?? '', 'credentials.json'), JSON.stringify(stored));
      world.events.push('pair');
      return ok();
    },
    id: () => ok('1001\n'),
    launchctl: (args) => {
      if (!world.session) {
        return { code: 125, stderr: 'Domain does not support specified action', stdout: '' };
      }
      return args[1] === 'gui/1001' ? ok() : { code: 113, stderr: '', stdout: '' };
    },
    systemctl: (args) => {
      if (args[1] === 'stop') {
        world.running = false;
        world.events.push('stop');
        return ok();
      }
      return world.running ? ok('active\n') : { code: 3, stderr: '', stdout: 'inactive\n' };
    },
  });
  const root = scriptedExecutor(join(scratch, 'root'));

  const connect: SshConnect = async (machine, login, connectOptions) => {
    await appendFile(
      connectOptions.knownHostsFile,
      knownHostsLines(knownHostsName(machine.identity, machine.port), machine.hostKeys),
    );
    world.opened += 1;
    if (connectOptions.inspection) {
      world.inspections.push({
        checks: connectOptions.inspection.needsFacts,
        login: login.account,
        priorExecutors: world.actedAs.length,
      });
      connectOptions.inspection.report({ error: 'Inspection timed out.' });
    }
    const copy = connectOptions.copy ?? 'root';
    world.logins.push({
      account: login.account,
      copy,
      credential: 'password' in login ? 'password' : 'key',
    });
    return {
      close: async () => {
        world.closed += 1;
      },
      copy,
      executor: async (as) => {
        const account = actingAccount(as, login.account);
        world.actedAs.push(account);
        return account === 'user' ? managed : root;
      },
      installed:
        copy === 'login'
          ? `${home}/.local/state/handspike-executor/handspike-agent`
          : '/usr/local/libexec/handspike/handspike-agent',
      target: world.target,
    };
  };

  const formulas = new Map<string, Formula>(
    [...adoptionFormulas].map(([name, formula]) => [
      name,
      name === 'agent.stopped' || name === 'agent.pairing' ? formula : holds(formula),
    ]),
  );
  const service = formulas.get('agent.service');
  if (service !== undefined) {
    formulas.set('agent.service', {
      ...service,
      apply: async () => {
        world.running = true;
        world.events.push('start');
        return { detail: 'started', ok: true };
      },
      check: (_inputs, found) =>
        typeof found === 'object' && found !== null && 'running' in found && found.running === true,
      probe: async () => ({ found: { running: world.running }, known: true }),
    });
  }

  let clock = 0;
  const context: AdoptionContext = {
    builds: hubBuilds(join(scratch, 'builds'), '0.0.0'),
    connect: options.connect ?? connect,
    connectionsFolder: join(scratch, 'ssh', 'c'),
    database,
    formulas,
    hubKey: {
      keyFile: join(scratch, 'ssh', 'id_ed25519'),
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample handspike-hub',
    },
    knownHostsFile: join(scratch, 'known_hosts'),
    now: () => new Date(Date.UTC(2026, 11, 2, 12) + clock++ * 1000).toISOString(),
    version: '0.0.0',
  };
  const credentials = nodeCredentials(database);
  const storeOnMachine = async () => readAgentStore(managed, state);
  const writeStore = (text: string) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), text);
  };
  return {
    accountOnly,
    context,
    credentials,
    database,
    declaration,
    scratch,
    storeOnMachine,
    world,
    writeStore,
  };
}

const statusOf = (record: Awaited<ReturnType<typeof adopt>>, formula: string) =>
  record.operations.find((each) => each.formula === formula);

test('a credential store it cannot read fails agent.pairing, and the Hub’s credentials stay', async () => {
  const h = harness();
  const old = h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  const held = h.credentials.pairingHashes(nodeA);
  h.writeStore('not json');
  const record = await adopt(h.context, h.declaration());
  expect(statusOf(record, 'agent.pairing')).toMatchObject({
    detail: expect.stringContaining('does not know this shape'),
    status: 'failed',
  });
  expect(h.world.events).toEqual([]);
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toBeDefined();
});

test('a store unreadable when the run planned fails agent.pairing even if it reads before the probe', async () => {
  const h = harness();
  const old = h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  h.writeStore('not json');
  // The run plans while it builds agent.stopped's inputs; the store is mended before the probe.
  const stopped = h.context.formulas.get('agent.stopped') as Formula;
  const mending: Formula = {
    ...stopped,
    probe: async (ctx, inputs) => {
      h.writeStore(
        JSON.stringify({
          agent_credential: old.agentCredential,
          hub_credential_sha256: old.hubCredentialSha256,
          hub_origin: 'http://hub.example.com:7420',
          node: 'node-a',
        }),
      );
      return stopped.probe(ctx, inputs);
    },
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['agent.stopped', mending]]),
  };
  const record = await adopt(context, h.declaration());
  expect(statusOf(record, 'agent.pairing')?.status).toBe('failed');
  expect(h.world.events).toEqual([]);
});

test('a revoke between the plan and the record leaves the Node revoked and fails agent.pairing', async () => {
  const h = harness();
  h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  // `node revoke` while the run pairs the Agent, after the run planned the new set.
  const pairing = h.context.formulas.get('agent.pairing') as Formula;
  const revoking: Formula = {
    ...pairing,
    probe: async (ctx, inputs) => {
      h.credentials.revoke(nodeA, '2026-12-01T12:30:00.000Z');
      return pairing.probe(ctx, inputs);
    },
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['agent.pairing', revoking]]),
  };
  const record = await adopt(context, h.declaration());
  expect(statusOf(record, 'agent.pairing')).toMatchObject({
    detail: expect.stringContaining('changed while this run paired it'),
    status: 'failed',
  });
  expect(h.credentials.node(nodeA)?.revokedAt).toBe('2026-12-01T12:30:00.000Z');
  expect(h.credentials.pairingHashes(nodeA)).toBeUndefined();
});

test('a pair that fails leaves the old credentials accepted', async () => {
  const h = harness();
  const old = h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  const held = h.credentials.pairingHashes(nodeA);
  h.world.pairFails = true;
  const record = await adopt(h.context, h.declaration());
  expect(statusOf(record, 'agent.pairing')?.status).toBe('failed');
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toEqual({
    kind: 'agent',
    node: 'node-a',
  });
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
});

test('pairing again stops the Agent, pairs it, and the service starts it; a converged run changes nothing', async () => {
  const h = harness();
  const old = h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  const first = await adopt(h.context, h.declaration());
  expect(first.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.events).toEqual(['stop', 'pair', 'start']);
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toBeUndefined();
  const held = h.credentials.pairingHashes(nodeA);
  expect(await h.storeOnMachine()).toMatchObject({ kind: 'paired', ...held });
  const paired = h.credentials.node(nodeA);

  const again = await adopt(h.context, h.declaration());
  expect(again.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(statusOf(again, 'agent.stopped')?.detail).toBe('already holds');
  expect(statusOf(again, 'agent.pairing')?.detail).toBe('already holds');
  expect(h.world.events).toEqual(['stop', 'pair', 'start']);
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
  expect(h.credentials.node(nodeA)).toEqual(paired);
});

test('a re-pair whose binary cannot be placed leaves the running Agent running', async () => {
  const h = harness();
  h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  const binary = h.context.formulas.get('handspike.binary');
  expect(binary).toBeDefined();
  const failing: Formula = {
    ...(binary as Formula),
    apply: async () => ({ detail: 'no space left', ok: false }),
    check: () => false,
    probe: async () => ({ found: {}, known: true }),
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['handspike.binary', failing]]),
  };
  const record = await adopt(context, h.declaration());
  expect(statusOf(record, 'handspike.binary')?.status).toBe('failed');
  expect(statusOf(record, 'agent.stopped')?.status).toBe('skipped');
  expect(h.world.events).toEqual([]);
  expect(h.world.running).toBe(true);
});

test('an adoption records the account the Agent runs as only once agent.service completes', async () => {
  const h = harness();
  await adopt(h.context, h.declaration());
  expect(sshRoutes(h.database).get(nodeA)?.managedAccount).toBe('user');
  const binary = h.context.formulas.get('handspike.binary');
  expect(binary).toBeDefined();
  const failing: Formula = {
    ...(binary as Formula),
    apply: async () => ({ detail: 'no space left', ok: false }),
    check: () => false,
    probe: async () => ({ found: {}, known: true }),
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['handspike.binary', failing]]),
  };
  const record = await adopt(context, { ...h.declaration(), account: 'other' });
  expect(statusOf(record, 'agent.service')?.status).toBe('skipped');
  // The reinstall still acts as the account the running Agent runs as.
  expect(sshRoutes(h.database).get(nodeA)?.managedAccount).toBe('user');
  expect(h.world.running).toBe(true);
});

test('a re-pair on Linux whose account cannot linger leaves the running Agent running', async () => {
  const h = harness();
  h.credentials.pair(nodeA, '2026-12-01T12:00:00.000Z', agentOrigin);
  const lingering = h.context.formulas.get('agent.lingering');
  expect(lingering).toBeDefined();
  const failing: Formula = {
    ...(lingering as Formula),
    apply: async () => ({ detail: 'loginctl refused', ok: false }),
    check: () => false,
    probe: async () => ({ found: {}, known: true }),
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['agent.lingering', failing]]),
  };
  const record = await adopt(context, h.declaration());
  expect(statusOf(record, 'agent.lingering')?.status).toBe('failed');
  expect(statusOf(record, 'agent.stopped')?.status).toBe('skipped');
  expect(h.world.events).toEqual([]);
  expect(h.world.running).toBe(true);
});

test('the route is recorded once the machine’s keys are pinned, even when the connection then fails', async () => {
  const pinned = harness({
    connect: async (machine, _login, options) => {
      await appendFile(
        options.knownHostsFile,
        knownHostsLines(knownHostsName(machine.identity, machine.port), machine.hostKeys),
      );
      throw new Error('The login was refused.');
    },
  });
  await adopt(pinned.context, pinned.declaration());
  expect(sshRoutes(pinned.database).get(nodeA)).toMatchObject({ address: '192.0.2.10', port: 22 });

  const refused = harness({
    connect: async () => {
      throw new Error('The host key does not match.');
    },
  });
  await adopt(refused.context, refused.declaration());
  expect(sshRoutes(refused.database).get(nodeA)).toBeUndefined();

  // A pin of other keys, left without a route, is not this declaration's: it claims no route.
  const otherKeys = harness({
    connect: async (machine, _login, options) => {
      await appendFile(
        options.knownHostsFile,
        knownHostsLines(knownHostsName(machine.identity, machine.port), [
          'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherMachineKey',
        ]),
      );
      throw new Error('The declared keys differ from the pin.');
    },
  });
  await adopt(otherKeys.context, otherKeys.declaration());
  expect(sshRoutes(otherKeys.database).get(nodeA)).toBeUndefined();
});

test('a route that cannot be recorded fails the run, and the connection it opened is closed', async () => {
  const h = harness();
  h.database.run(
    "CREATE TRIGGER refuse_route BEFORE INSERT ON ssh_route BEGIN SELECT RAISE(ABORT, 'no route'); END",
  );
  const record = await adopt(h.context, h.declaration());
  expect(record.operations[0]?.status).toBe('failed');
  expect(h.world.opened).toBeGreaterThan(0);
  expect(h.world.closed).toBe(h.world.opened);
});

test('a machine another Node is reached at is refused before any run is recorded', async () => {
  const h = harness();
  sshRoutes(h.database).record(
    nodeA,
    { account: 'handspike', address: '192.0.2.10', port: 22 },
    '2026-12-01T12:00:00.000Z',
  );
  await expect(adopt(h.context, h.declaration(nodeB))).rejects.toThrow(AdoptionRefusedError);
  expect(hubRunStore(h.database).list(nodeB)).toEqual([]);
});

test('one machine by another name, its keys already pinned for another Node, is refused', async () => {
  const h = harness();
  await adopt(h.context, h.declaration());
  expect(sshRoutes(h.database).get(nodeA)).toBeDefined();
  const alias = { ...h.declaration(nodeB), address: 'node-a.example.com' };
  await expect(adopt(h.context, alias)).rejects.toThrow(/pinned for node-a/u);
  expect(hubRunStore(h.database).list(nodeB)).toEqual([]);
});

test('by default the Hub logs in as the one account, authorizes its key there, and places and pairs the Agent, never as root', async () => {
  const h = harness();
  h.world.running = false;
  const record = await adopt(h.context, h.accountOnly());
  expect(record.operations.map((each) => [each.operation, each.status, each.account])).toEqual([
    ['access.authorized-key:~/.ssh/authorized_keys', 'completed', 'user'],
    ['access.login:user', 'completed', 'user'],
    ['handspike.binary:~/.local/bin/handspike-agent', 'completed', 'user'],
    ['agent.stopped:user', 'completed', 'user'],
    ['agent.pairing:node-a', 'completed', 'user'],
    ['agent.service:user', 'completed', 'user'],
  ]);
  expect(h.world.logins).toEqual([
    { account: 'user', copy: 'login', credential: 'password' },
    { account: 'user', copy: 'login', credential: 'key' },
  ]);
  expect(new Set(h.world.actedAs)).toEqual(new Set(['user']));
  expect(record.startsAtNextLogin).toBe(false);
  expect(sshRoutes(h.database).get(nodeA)).toMatchObject({
    account: 'user',
    managedAccount: 'user',
  });
});

test('the server pattern keeps its split arrangement: the Hub logs in as its own account, and root does the root work', async () => {
  const h = harness();
  const record = await adopt(h.context, h.declaration());
  expect(record.operations.map((each) => each.operation)).toEqual([
    'access.account:handspike',
    'access.authorized-keys:~/.ssh/authorized_keys',
    'access.sudo:handspike',
    'access.login:handspike',
    'access.no-passwordless-sudo:user',
    'handspike.binary:~/.local/bin/handspike-agent',
    'agent.lingering:user',
    'agent.stopped:user',
    'agent.pairing:node-a',
    'agent.service:user',
  ]);
  expect(h.world.logins).toEqual([
    { account: 'admin', copy: 'root', credential: 'password' },
    { account: 'handspike', copy: 'root', credential: 'key' },
  ]);
  expect(h.world.actedAs).toContain('root');
  expect(sshRoutes(h.database).get(nodeA)?.account).toBe('handspike');
});

test('a Node adopted as one account is refused under the server pattern, since its route is another account', async () => {
  const h = harness();
  h.world.running = false;
  await adopt(h.context, h.accountOnly());
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(AdoptionRefusedError);
});

test('on macOS with no desktop session, the run completes with the Agent paired, to start at the next login', async () => {
  const h = harness();
  h.world.running = false;
  h.world.session = false;
  h.world.target = 'darwin-arm64';
  const service = h.context.formulas.get('agent.service') as Formula;
  const context = {
    ...h.context,
    formulas: new Map([
      ...h.context.formulas,
      [
        'agent.service',
        {
          ...service,
          check: () => true,
          probe: async () => ({ found: {}, known: true }),
        } as Formula,
      ],
    ]),
  };
  const record = await adopt(context, h.accountOnly(nodeA, 'macos'));
  expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(record.startsAtNextLogin).toBe(true);
  expect(h.world.events).toEqual(['pair']);
  expect(h.credentials.pairingHashes(nodeA)).toBeDefined();
});

test('on macOS with a desktop session, the run does not wait for a next login', async () => {
  const h = harness();
  h.world.running = false;
  h.world.target = 'darwin-arm64';
  const service = h.context.formulas.get('agent.service') as Formula;
  const context = {
    ...h.context,
    formulas: new Map([
      ...h.context.formulas,
      [
        'agent.service',
        {
          ...service,
          check: () => true,
          probe: async () => ({ found: {}, known: true }),
        } as Formula,
      ],
    ]),
  };
  const record = await adopt(context, h.accountOnly(nodeA, 'macos'));
  expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(record.startsAtNextLogin).toBe(false);
});

test('the bootstrap login inspects once before any executor and a failed inspection still permits adoption', async () => {
  const h = harness();
  const record = await adopt(h.context, { ...h.declaration(), needsFacts: ['program:editor'] });
  expect(h.world.inspections).toEqual([
    { checks: ['program:editor'], login: 'admin', priorExecutors: 0 },
  ]);
  expect(record.inspection).toEqual({ error: 'Inspection timed out.' });
  expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.events).toEqual(['stop', 'pair', 'start']);
});

// The bootstrap password must stay out of every record and backup the Hub keeps, and out of the
// machine's files, whatever becomes of the run (HSPK-68). Each value is a phrase of plain words,
// which no redaction by shape removes, so only its removal by value can keep it out.

/** Records each password the connections are handed, so a test can tell it travelled. */
function offering(connect: SshConnect): { connect: SshConnect; offered: string[] } {
  const offered: string[] = [];
  return {
    connect: async (machine, login, options) => {
      if ('password' in login) {
        offered.push(login.password);
      }
      return connect(machine, login, options);
    },
    offered,
  };
}

/**
 * The files of the scratch folder that hold `password`, after a `VACUUM INTO` copy of the open
 * database is made in it, as a migration backup is. The scan covers the database, its log, the
 * copy, the known-hosts file, and the machine's home, with the Agent's state and the run's
 * backups. It must have read the database and its log for the answer to mean anything.
 */
function filesHoldingPassword(
  h: ReturnType<typeof harness>,
  password: string,
  database = h.database,
): readonly string[] {
  mkdirSync(join(h.scratch, 'backup'), { recursive: true });
  const copy = join(h.scratch, 'backup', `hub-${String(Date.now())}-${Math.random()}.db`);
  backUpDatabase(database, copy);
  const scan = scanFolder(h.scratch, password);
  expect(scan.scanned).toEqual(expect.arrayContaining(['hub.db', 'hub.db-wal']));
  expect(scan.scanned.some((name) => name.startsWith('backup/'))).toBe(true);
  return scan.holding;
}

test.each([
  ['under the server pattern', false],
  ['as one account', true],
])(
  'a completed adoption %s keeps the bootstrap password out of every record, backup, and file',
  async (_kind, oneAccount) => {
    const h = harness();
    const password = oneAccount
      ? 'orchard pebble whistles softly'
      : 'harbor violet counts backward';
    const offer = offering(h.context.connect);
    const base = oneAccount ? h.accountOnly() : h.declaration();
    const declared = { ...base, bootstrap: { ...base.bootstrap, password } };
    const record = await adopt({ ...h.context, connect: offer.connect }, declared);
    expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
    expect(offer.offered).toEqual([password]);
    expect(await h.storeOnMachine()).toMatchObject({ kind: 'paired' });
    expect(textsHolding([JSON.stringify(record)], password)).toEqual([]);
    expect(filesHoldingPassword(h, password)).toEqual([]);
  },
);

test('a refused bootstrap login, and an operation that echoes the password, keep it out of the records', async () => {
  const h = harness();
  const password = 'saddle crimson ferry ninety';
  const declared = { ...h.declaration(), bootstrap: { account: 'admin', password } };
  const refusing = offering(async () => {
    throw new Error(`Permission denied for admin with ${password}, please try again.`);
  });
  const refused = await adopt({ ...h.context, connect: refusing.connect }, declared);
  expect(refusing.offered).toEqual([password]);
  expect(refused.operations[0]).toMatchObject({ status: 'failed' });

  // A login that succeeds, then a program that writes the password back in its failure.
  const echoing = offering(h.context.connect);
  const account = h.context.formulas.get('access.account') as Formula;
  const formulas = new Map([
    ...h.context.formulas,
    [
      'access.account',
      {
        ...account,
        apply: async () => ({ detail: `useradd: unexpected input "${password}"`, ok: false }),
        check: () => false,
      } as Formula,
    ],
  ]);
  const echoed = await adopt({ ...h.context, connect: echoing.connect, formulas }, declared);
  expect(echoing.offered).toEqual([password]);
  expect(echoed.operations[0]).toMatchObject({
    detail: expect.stringContaining('useradd: unexpected input'),
    status: 'failed',
  });
  expect(textsHolding([JSON.stringify([refused, echoed])], password)).toEqual([]);
  expect(filesHoldingPassword(h, password)).toEqual([]);
});

test('an adoption the Hub stops part way, whose connection then drops, and the adoption that replays it keep the password out', async () => {
  const h = harness();
  h.world.running = false;
  const password = 'meadow anchor folds twice';
  const declared = { ...h.accountOnly(), bootstrap: { account: 'user', password } };
  const offer = offering(h.context.connect);
  const service = h.context.formulas.get('agent.service') as Formula;
  const reached = Promise.withResolvers<void>();
  const drop = Promise.withResolvers<void>();
  const stalling = new Map([
    ...h.context.formulas,
    [
      'agent.service',
      {
        ...service,
        apply: async () => {
          reached.resolve();
          await drop.promise;
          throw new Error(`the connection closed while sending ${password}`);
        },
      } as Formula,
    ],
  ]);
  const first = adopt({ ...h.context, connect: offer.connect, formulas: stalling }, declared);
  await reached.promise;
  // What a Hub that stops here leaves at rest: the run recorded and not ended.
  const stopped = join(h.scratch, 'stopped.db');
  backUpDatabase(h.database, stopped);
  // With the files beside it, as they stood then: the store's key and the trust file.
  const database = join(h.scratch, 'hub.db');
  copyFileSync(storeKeyPath(database), storeKeyPath(stopped));
  copyFileSync(trustFilePath(database), trustFilePath(stopped));
  expect(filesHoldingPassword(h, password)).toEqual([]);

  drop.resolve();
  const dropped = await first;
  expect(dropped.operations.at(-1)).toMatchObject({
    detail: expect.stringContaining('the connection closed'),
    status: 'failed',
  });
  expect(textsHolding([JSON.stringify(dropped)], password)).toEqual([]);
  expect(filesHoldingPassword(h, password)).toEqual([]);

  // The Hub starts again on what it left, ends the stopped run, and adopts the machine again.
  const restarted = openDatabase(stopped);
  try {
    const ended = hubRunStore(restarted).endStopped(nodeA, '2026-12-02T13:00:00.000Z');
    expect(ended).toEqual([dropped.run]);
    const again = await adopt(
      { ...h.context, connect: offer.connect, database: restarted },
      declared,
    );
    expect(again.operations.every((each) => each.status === 'completed')).toBe(true);
    expect(offer.offered).toEqual([password, password]);
    expect(textsHolding([JSON.stringify(again)], password)).toEqual([]);
    expect(filesHoldingPassword(h, password, restarted)).toEqual([]);
    const scan = scanFolder(h.scratch, password);
    expect(scan.scanned).toEqual(expect.arrayContaining(['stopped.db', 'stopped.db-wal']));
  } finally {
    restarted.close();
  }
});
