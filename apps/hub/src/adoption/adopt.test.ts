import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import {
  approvalProof,
  newPairingCode,
  pairingSignature,
  sameSignature,
} from '@handspike/api/pairing.js';
import type { PairingCode } from '@handspike/api/pairing.js';
import type { RunResult } from '@handspike/engine/executor/executor.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { readAgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { nodeReporter } from '../apply/fixture.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { networkHold } from '../database/network-hold.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { runStore } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import type { SshAccount, SshConnect } from '../ssh/connection.js';
import { knownHostsLines, knownHostsName } from '../ssh/known-hosts.js';
import { storeKeyPath } from '../store/key-file.js';
import { hubStore, trustAnchorEntry } from '../store/store.js';
import { anchorSha256, hubTrustAnchor } from '../store/trust-anchor.js';
import { trustFilePath } from '../store/trust-file.js';
import { hubBuilds } from '../update/builds.js';
import { adopt, AdoptionRefusedError } from './adopt.js';
import type { AdoptionContext } from './adopt.js';
import type { Declaration } from './declaration.js';
import { adoptionFormulas } from './formulas.js';

// Adoption through a fake SSH connection whose executors act on a scratch folder, with the access
// and install formulas made to hold at once, so what is tested is how the Hub pairs the Agent, and
// how it records the machine's route: the real `agent.stopped` and `agent.pairing` run against a
// scripted Agent, whose `pair` sends its pairing request to the Hub's own store and finishes it as
// the Agent's does, and `agent.service` only starts it.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const hubOrigin = 'https://hub.example.com:7420';

const ok = (stdout = ''): RunResult => ({ code: 0, stderr: '', stdout });

/** A program's JSON result, as the Agent's `pair` writes it. */
const answer = (value: unknown): RunResult => ok(JSON.stringify(value));

/** The pairing request file the scripted Agent keeps between runs of its `pair`, as the Agent does. */
type AgentRequest = {
  code: PairingCode;
  agentCredential: string;
  cliCredential: string;
  signature: string;
};

/**
 * What the machine's Agent does: whether it runs, whether `pair` fails, its pairing request and
 * every secret it made, and what happened; whether the account has a desktop session; and how the
 * Hub logged in and which accounts it acted as.
 */
type World = {
  inspections: { login: string; checks: readonly string[]; priorExecutors: number }[];
  running: boolean;
  /** `pair` fails at once on its next calls while this is above 0, which counts down. */
  pairFails: number;
  /** `pair` signs its next pairing request under another anchor than the Hub's. */
  otherAnchor: boolean;
  /**
   * The next `pair` that finishes an approved pairing request stops after it writes the credential
   * store, before the CLI's credential file and the removal of the pairing request file.
   */
  stopsAfterStore: boolean;
  request: AgentRequest | undefined;
  /** Every pairing code and credential the Agent made. */
  secrets: string[];
  /** The calls of `pair` that sent a pairing request. */
  sent: number;
  events: string[];
  opened: number;
  closed: number;
  session: boolean;
  logins: { account: string; credential: 'password' | 'key'; copy: string }[];
  target: 'linux-x64' | 'darwin-arm64';
  actedAs: string[];
  /** The listen address of each probe of `agent.service`, as the run gave it. */
  listens: string[];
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
  hubOrigin,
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

async function harness(options: { connect?: SshConnect } = {}) {
  const scratch = makeScratchDirectory('adopt-');
  const database = openDatabase(join(scratch, 'hub.db'));
  const anchor = await hubTrustAnchor(database, runOpenssl);
  const home = join(scratch, 'home');
  const state = join(home, '.local/state/handspike-agent/state');
  const world: World = {
    actedAs: [],
    closed: 0,
    events: [],
    inspections: [],
    listens: [],
    logins: [],
    opened: 0,
    otherAnchor: false,
    pairFails: 0,
    request: undefined,
    running: true,
    secrets: [],
    sent: 0,
    session: true,
    stopsAfterStore: false,
    target: 'linux-x64',
  };
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 2, 12) + clock++ * 1000).toISOString();
  const requests = pairingRequests(database);
  const requestFile = join(state, 'pairing-request.json');
  const cliCredentialFile = join(home, '.local/state/handspike/credential.json');

  // The Agent's `pair --no-wait`: takes up its pairing request on the Hub, finishing an approved
  // one, or sends a new one and answers pending with its code.
  const pair = (args: readonly string[]): RunResult => {
    const option = (name: string) => args[args.indexOf(name) + 1] ?? '';
    const node = nodeIdentitySchema.parse(option('--node'));
    const kept = world.request;
    if (kept !== undefined) {
      const read = requests.read(kept.signature, now());
      if (read?.state === 'approved') {
        if (
          !sameSignature(
            read.proof,
            approvalProof(kept.code, {
              hubCredentialSha256: read.hub_credential_sha256,
              signature: kept.signature,
            }),
          )
        ) {
          return {
            code: 76,
            stderr: 'The proof is not the one the pairing code makes.',
            stdout: '',
          };
        }
        mkdirSync(option('--state'), { recursive: true });
        writeFileSync(
          join(option('--state'), 'credentials.json'),
          JSON.stringify({
            agent_credential: kept.agentCredential,
            hub_anchor: anchor.certificate,
            hub_credential_sha256: read.hub_credential_sha256,
            hub_origin: option('--hub'),
            node,
          }),
        );
        if (world.stopsAfterStore) {
          world.stopsAfterStore = false;
          return { code: 77, stderr: 'The CLI credential file could not be written.', stdout: '' };
        }
        mkdirSync(join(cliCredentialFile, '..'), { recursive: true });
        writeFileSync(cliCredentialFile, JSON.stringify({ credential: kept.cliCredential }));
        rmSync(requestFile, { force: true });
        world.request = undefined;
        world.events.push('pair');
        return answer({ hub_origin: option('--hub'), node, state: 'paired' });
      }
      if (read?.state === 'pending') {
        return answer({
          code: kept.code,
          expires_at: read.expires_at,
          hub_origin: option('--hub'),
          node,
          state: 'pending',
        });
      }
      world.request = undefined;
      rmSync(requestFile, { force: true });
      if (read === undefined) {
        return { code: 75, stderr: 'The Hub holds no such pairing request.', stdout: '' };
      }
    }
    const code = newPairingCode();
    const agentCredential = newCredential('agent');
    const cliCredential = newCredential('cli');
    world.secrets.push(code, agentCredential, cliCredential);
    const hashes = {
      agentCredentialSha256: credentialHash(agentCredential),
      cliCredentialSha256: credentialHash(cliCredential),
    };
    const signature = pairingSignature(code, {
      ...hashes,
      anchorSha256: world.otherAnchor ? 'f'.repeat(64) : anchorSha256(anchor.certificate),
      node,
    });
    world.request = { agentCredential, cliCredential, code, signature };
    mkdirSync(state, { recursive: true });
    writeFileSync(requestFile, '{}');
    const posted = requests.post(
      {
        agent_credential_sha256: hashes.agentCredentialSha256,
        cli_credential_sha256: hashes.cliCredentialSha256,
        node,
        signature,
      },
      now(),
    );
    if (posted.kind !== 'held' || posted.answer.state !== 'pending') {
      return { code: 75, stderr: 'The Hub would not hold the pairing request.', stdout: '' };
    }
    world.sent += 1;
    world.events.push('request');
    return answer({
      code,
      expires_at: posted.answer.expires_at,
      hub_origin: option('--hub'),
      node,
      state: 'pending',
    });
  };
  mkdirSync(join(scratch, 'builds', '0.0.0'), { recursive: true });
  writeFileSync(join(scratch, 'builds', '0.0.0', 'handspike-agent-linux-x64'), 'agent build');
  writeFileSync(join(scratch, 'builds', '0.0.0', 'handspike-agent-darwin-arm64'), 'agent build');

  const managed = scriptedExecutor(home, {
    [join(home, '.local/bin/handspike-agent')]: (args) => {
      if (world.running) {
        return { code: 75, stderr: 'The Agent is running; stop it, then pair it.', stdout: '' };
      }
      if (world.pairFails > 0) {
        world.pairFails -= 1;
        return { code: 69, stderr: 'The Hub could not be reached or verified.', stdout: '' };
      }
      return pair(args);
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
      probe: async (_ctx, inputs) => {
        world.listens.push((inputs as { listen: string }).listen);
        return { found: { running: world.running }, known: true };
      },
    });
  }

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
    now,
    version: '0.0.0',
  };
  const credentials = nodeCredentials(database);
  const storeOnMachine = async () => readAgentStore(managed, state);
  const writeStore = (text: string) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), text);
  };
  // Every pairing request the Hub holds, of any state.
  const requestCount = () =>
    database.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM pairing_request').get()
      ?.count ?? 0;
  return {
    accountOnly,
    cliCredentialFile,
    context,
    credentials,
    database,
    declaration,
    now,
    requestCount,
    requestFile,
    scratch,
    storeOnMachine,
    world,
    writeStore,
  };
}

const statusOf = (record: Awaited<ReturnType<typeof adopt>>, formula: string) =>
  record.operations.find((each) => each.formula === formula);

test('a Hub that has never served is refused before any run is recorded, saying to serve first', async () => {
  const h = await harness();
  hubStore(h.database).remove(trustAnchorEntry);
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(AdoptionRefusedError);
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(/handspike-hub serve/u);
  expect(hubRunStore(h.database).list(nodeA)).toEqual([]);
  expect(h.world.opened).toBe(0);
});

test('a credential store it cannot read fails agent.pairing, makes no pairing request, and the Hub’s credentials stay', async () => {
  const h = await harness();
  const old = pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  const held = h.credentials.pairingHashes(nodeA);
  h.writeStore('not json');
  const record = await adopt(h.context, h.declaration());
  expect(statusOf(record, 'agent.pairing')).toMatchObject({
    detail: expect.stringContaining('does not know this shape'),
    status: 'failed',
  });
  expect(h.world.events).toEqual([]);
  expect(h.requestCount()).toBe(0);
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toBeDefined();
});

test('a store unreadable when the run planned fails agent.pairing even if it reads before the probe', async () => {
  const h = await harness();
  const old = pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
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
          hub_origin: hubOrigin,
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

test('a pair that fails before it sends a pairing request approves nothing, and the old credentials stay accepted', async () => {
  const h = await harness();
  const old = pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  const held = h.credentials.pairingHashes(nodeA);
  h.world.pairFails = 1;
  const record = await adopt(h.context, h.declaration());
  expect(statusOf(record, 'agent.pairing')).toMatchObject({
    detail: expect.stringContaining('could not be reached'),
    status: 'failed',
  });
  expect(h.requestCount()).toBe(0);
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toEqual({
    kind: 'agent',
    node: 'node-a',
  });
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
});

test('pairing again stops the Agent, approves its pairing request with replacement, finishes it, and the service starts it; a converged run makes no pairing request', async () => {
  const h = await harness();
  const old = pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  const first = await adopt(h.context, h.declaration());
  expect(first.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.events).toEqual(['stop', 'request', 'pair', 'start']);
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toBeUndefined();
  expect(hubCredentials(h.database).get(nodeA)).not.toBe(old.hubCredential);
  const held = h.credentials.pairingHashes(nodeA);
  expect(await h.storeOnMachine()).toMatchObject({ hubOrigin, kind: 'paired', ...held });
  const [, cliCredential] = h.world.secrets.slice(1);
  expect(h.credentials.callerFor(credentialHash(cliCredential ?? ''))).toEqual({
    kind: 'cli',
    node: 'node-a',
  });
  const paired = h.credentials.node(nodeA);
  const requests = h.requestCount();

  const again = await adopt(h.context, h.declaration());
  expect(again.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(statusOf(again, 'agent.stopped')?.detail).toBe('already holds');
  expect(statusOf(again, 'agent.pairing')?.detail).toBe('already holds');
  expect(h.world.events).toEqual(['stop', 'request', 'pair', 'start']);
  expect(h.world.sent).toBe(1);
  expect(h.requestCount()).toBe(requests);
  expect(h.credentials.pairingHashes(nodeA)).toEqual(held);
  expect(h.credentials.node(nodeA)).toEqual(paired);
});

test('an adoption that stopped after the approval is finished by the next, which approves nothing', async () => {
  const h = await harness();
  // The first `pair` sends the pairing request, which the Hub approves; the second, which would
  // finish it, fails, as a connection that drops would.
  const pairing = h.context.formulas.get('agent.pairing') as Formula;
  const dropping: Formula = {
    ...pairing,
    apply: async () => ({ detail: 'the connection closed', ok: false }),
  };
  const stopped = await adopt(
    { ...h.context, formulas: new Map([...h.context.formulas, ['agent.pairing', dropping]]) },
    h.declaration(),
  );
  expect(statusOf(stopped, 'agent.pairing')?.status).toBe('failed');
  const approved = h.credentials.pairingHashes(nodeA);
  expect(approved).toBeDefined();
  expect(await h.storeOnMachine()).toEqual({ kind: 'unfinished' });

  const finished = await adopt(h.context, h.declaration());
  expect(finished.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.sent).toBe(1);
  expect(h.credentials.pairingHashes(nodeA)).toEqual(approved);
  expect(await h.storeOnMachine()).toMatchObject({ kind: 'paired', ...approved });
});

test('a pair stopped between the credential store and the CLI’s credential file is finished by the next adoption', async () => {
  const h = await harness();
  h.world.stopsAfterStore = true;
  const stopped = await adopt(h.context, h.declaration());
  expect(statusOf(stopped, 'agent.pairing')?.status).toBe('failed');
  expect(await h.storeOnMachine()).toEqual({ kind: 'unfinished' });
  expect(existsSync(h.cliCredentialFile)).toBe(false);
  expect(existsSync(h.requestFile)).toBe(true);

  const finished = await adopt(h.context, h.declaration());
  expect(finished.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.events).toEqual(['stop', 'request', 'pair', 'start']);
  expect(h.world.sent).toBe(1);
  expect(existsSync(h.cliCredentialFile)).toBe(true);
  expect(existsSync(h.requestFile)).toBe(false);
});

test('the Agent’s service listens on the loopback address at the declared port, and the Hub records no address for it', async () => {
  const h = await harness();
  const record = await adopt(h.context, { ...h.declaration(), agentPort: 7422 });
  expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(new Set(h.world.listens)).toEqual(new Set(['127.0.0.1:7422']));
  expect(h.credentials.node(nodeA)).toEqual({
    node: 'node-a',
    pairedAt: expect.any(String),
    revokedAt: undefined,
  });
  for (const address of ['192.0.2.10:7422', '127.0.0.1:7422']) {
    expect(
      scanFolder(h.scratch, address).holding.filter((name) => name.startsWith('hub.db')),
    ).toEqual([]);
  }
});

test('an approval that does not end approved fails agent.pairing, naming how it ended', async () => {
  const h = await harness();
  const old = pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  // The Agent took another anchor than this Hub's, so the code makes no signature the Hub holds.
  h.world.otherAnchor = true;
  const record = await adopt(h.context, h.declaration());
  expect(statusOf(record, 'agent.pairing')).toMatchObject({
    detail: expect.stringContaining('ended as no-match'),
    status: 'failed',
  });
  expect(statusOf(record, 'agent.service')?.status).toBe('skipped');
  expect(h.credentials.callerFor(credentialHash(old.agentCredential))).toBeDefined();
  expect(textsHolding([JSON.stringify(record)], h.world.secrets[0] ?? '')).toEqual([]);
});

test('a revoke after the approval stands, and agent.pairing fails', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  // `node revoke` while the run pairs the Agent, after the Hub approved its pairing request.
  const pairing = h.context.formulas.get('agent.pairing') as Formula;
  const revoking: Formula = {
    ...pairing,
    probe: async (ctx, inputs) => {
      h.credentials.revoke(nodeA, '2026-12-02T12:30:00.000Z');
      return pairing.probe(ctx, inputs);
    },
  };
  const context = {
    ...h.context,
    formulas: new Map([...h.context.formulas, ['agent.pairing', revoking]]),
  };
  const record = await adopt(context, h.declaration());
  expect(statusOf(record, 'agent.pairing')?.status).toBe('failed');
  expect(h.credentials.node(nodeA)?.revokedAt).toBe('2026-12-02T12:30:00.000Z');
  expect(h.credentials.pairingHashes(nodeA)).toBeUndefined();
});

test('no pairing code and no credential comes to rest in what the Hub keeps or in the run it reports', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
  const completed = await adopt(h.context, h.declaration());
  expect(completed.operations.every((each) => each.status === 'completed')).toBe(true);
  // A second adoption whose approval fails, so a pending pairing request and its code are left.
  h.writeStore('{}');
  h.world.otherAnchor = true;
  const failed = await adopt(h.context, h.declaration());
  expect(statusOf(failed, 'agent.pairing')?.status).toBe('failed');
  const hubCredential = hubCredentials(h.database).get(nodeA) ?? '';
  const secrets = [...h.world.secrets, hubCredential];
  expect(secrets).toHaveLength(7);
  mkdirSync(join(h.scratch, 'backup'), { recursive: true });
  backUpDatabase(h.database, join(h.scratch, 'backup', 'hub.db'));
  for (const secret of secrets) {
    expect(textsHolding([JSON.stringify([completed, failed])], secret)).toEqual([]);
    // The machine's home is the Agent's: its credential store holds its credential, rightly.
    const scan = scanFolder(h.scratch, secret);
    expect(scan.scanned).toEqual(expect.arrayContaining(['hub.db', 'hub.db-wal', 'backup/hub.db']));
    expect(scan.holding.filter((name) => !name.startsWith('home/'))).toEqual([]);
  }
});

test('a re-pair whose binary cannot be placed leaves the running Agent running', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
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
  const h = await harness();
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

/** An adoption that failed once its Agent ran, whose first report then names a hold. */
async function heldAfterFailedAdoption() {
  const h = await harness();
  const service = h.context.formulas.get('agent.service') as Formula;
  const failing: Formula = {
    ...service,
    apply: async (...args) => {
      await service.apply(...args);
      return { detail: 'the connection was lost', ok: false };
    },
  };
  const formulas = new Map([...h.context.formulas, ['agent.service', failing]]);
  const first = await adopt({ ...h.context, formulas }, h.declaration());
  expect(statusOf(first, 'agent.service')?.status).toBe('failed');
  expect(sshRoutes(h.database).get(nodeA)).toMatchObject({ managedAccount: undefined });
  const reporter = nodeReporter(h.database, nodeA, h.now);
  reporter.report({ networkHold: { operation: 'scripts.step:route', run: newRunIdentity() } });
  return { ...h, reporter };
}

test('an adoption that failed once its Agent ran is finished under the hold its report brought, which stays', async () => {
  const h = await heldAfterFailedAdoption();
  const hold = networkHold(h.database, nodeA);
  expect(hold).toMatchObject({ checks: 'adoption', phase: 'failed' });
  const record = await adopt(h.context, h.declaration());
  expect(record.operations.map(({ status }) => status)).not.toContain('failed');
  expect(sshRoutes(h.database).get(nodeA)?.managedAccount).toBe('user');
  expect(networkHold(h.database, nodeA)).toEqual(hold);

  // Now the login can be checked, so the hold refuses an adoption like any other.
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(/verify-network node-a/u);
  expect(hubRunStore(h.database).list(nodeA)).toHaveLength(2);
});

test('a hold on a Node the Hub never reached over SSH refuses its adoption', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, h.now());
  const networkChange = { operation: 'scripts.step:route', run: newRunIdentity() };
  nodeReporter(h.database, nodeA, h.now).report({ networkHold: networkChange });
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(/verify-network node-a/u);
  expect(hubRunStore(h.database).list(nodeA)).toEqual([]);
});

test('a held Node that was revoked is adopted again, and what its earlier pairing left is told', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, h.now());
  nodeReporter(h.database, nodeA, h.now).report({
    networkHold: { operation: 'scripts.step:route', run: newRunIdentity() },
  });
  expect(h.credentials.revoke(nodeA, h.now())).toMatchObject({ setAside: { networkHold: true } });
  // The Hub can still note work for a revoked Node.
  behindStore(h.database).mark(nodeA, 'unreached', 'It was away.', undefined, h.now());
  const record = await adopt(h.context, h.declaration());
  expect(record.operations.map(({ status }) => status)).not.toContain('failed');
  expect(record.setAside).toMatchObject({ behind: true, networkHold: false });
  expect(behindStore(h.database).get(nodeA)).toBeUndefined();
});

test('an adoption still waits for a network run that is not over, whatever hold is there', async () => {
  const h = await heldAfterFailedAdoption();
  const change = {
    attended: true,
    barrier: true,
    formula: 'scripts.step',
    formulaVersion: 1,
    id: 'scripts.step:route',
    inputs: {},
    network: 'adoption' as const,
    requires: [],
  };
  runStore(h.database).recordPending(nodeA, newRunIdentity(), h.reporter.log, [change], h.now());
  await expect(adopt(h.context, h.declaration())).rejects.toThrow('Wait for the network run');
});

test('a hold that lets an adoption finish still refuses every other run the Hub carries out', async () => {
  const h = await heldAfterFailedAdoption();
  expect(() => hubRunStore(h.database).record(nodeA, newRunIdentity(), [], h.now())).toThrow(
    /verify-network node-a/u,
  );
});

test('a re-pair on Linux whose account cannot linger leaves the running Agent running', async () => {
  const h = await harness();
  pairForTest(h.database, nodeA, '2026-12-01T12:00:00.000Z');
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
  const pinned = await harness({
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

  const refused = await harness({
    connect: async () => {
      throw new Error('The host key does not match.');
    },
  });
  await adopt(refused.context, refused.declaration());
  expect(sshRoutes(refused.database).get(nodeA)).toBeUndefined();

  // A pin of other keys, left without a route, is not this declaration's: it claims no route.
  const otherKeys = await harness({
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
  const h = await harness();
  h.database.run(
    "CREATE TRIGGER refuse_route BEFORE INSERT ON ssh_route BEGIN SELECT RAISE(ABORT, 'no route'); END",
  );
  const record = await adopt(h.context, h.declaration());
  expect(record.operations[0]?.status).toBe('failed');
  expect(h.world.opened).toBeGreaterThan(0);
  expect(h.world.closed).toBe(h.world.opened);
});

test('a machine another Node is reached at is refused before any run is recorded', async () => {
  const h = await harness();
  sshRoutes(h.database).record(
    nodeA,
    { account: 'handspike', address: '192.0.2.10', port: 22 },
    '2026-12-01T12:00:00.000Z',
  );
  await expect(adopt(h.context, h.declaration(nodeB))).rejects.toThrow(AdoptionRefusedError);
  expect(hubRunStore(h.database).list(nodeB)).toEqual([]);
});

test('one machine by another name, its keys already pinned for another Node, is refused', async () => {
  const h = await harness();
  await adopt(h.context, h.declaration());
  expect(sshRoutes(h.database).get(nodeA)).toBeDefined();
  const alias = { ...h.declaration(nodeB), address: 'node-a.example.com' };
  await expect(adopt(h.context, alias)).rejects.toThrow(/pinned for node-a/u);
  expect(hubRunStore(h.database).list(nodeB)).toEqual([]);
});

test('by default the Hub logs in as the one account, authorizes its key there, and places and pairs the Agent, never as root', async () => {
  const h = await harness();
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
  const h = await harness();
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
  const h = await harness();
  h.world.running = false;
  await adopt(h.context, h.accountOnly());
  await expect(adopt(h.context, h.declaration())).rejects.toThrow(AdoptionRefusedError);
});

test('on macOS with no desktop session, the run completes with the Agent paired, to start at the next login', async () => {
  const h = await harness();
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
  expect(h.world.events).toEqual(['request', 'pair']);
  expect(h.credentials.pairingHashes(nodeA)).toBeDefined();
});

test('on macOS with a desktop session, the run does not wait for a next login', async () => {
  const h = await harness();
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
  const h = await harness();
  const record = await adopt(h.context, { ...h.declaration(), needsFacts: ['program:editor'] });
  expect(h.world.inspections).toEqual([
    { checks: ['program:editor'], login: 'admin', priorExecutors: 0 },
  ]);
  expect(record.inspection).toEqual({ error: 'Inspection timed out.' });
  expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
  expect(h.world.events).toEqual(['stop', 'request', 'pair', 'start']);
});

// The bootstrap password must stay out of every record and backup the Hub keeps, and out of the
// machine's files, whatever becomes of the run. Each value is a phrase of plain words,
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
  h: Awaited<ReturnType<typeof harness>>,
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
    const h = await harness();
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
  const h = await harness();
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
  const h = await harness();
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

test('adoption refuses an alias for a machine already pinned for another Node by operator-approved access', async () => {
  const h = await harness();
  const declared = h.declaration();
  recordAccessRoute(h.database, nodeB, {
    address: 'alias.example.com',
    administrator: 'operator',
    agent_state: '~/state',
    host_keys: [...declared.hostKeys],
    managed_account: 'user',
    port: 22,
  });
  await expect(adopt(h.context, declared)).rejects.toThrow(/Another Node holds/u);
  expect(h.world.opened).toBe(0);
});

test('re-adoption explains why it cannot change the managed account on an approved access route', async () => {
  const h = await harness();
  const declared = h.declaration();
  recordAccessRoute(h.database, nodeA, {
    address: '192.0.2.10',
    administrator: 'operator',
    agent_state: '~/state',
    host_keys: [...declared.hostKeys],
    managed_account: 'user',
    port: 22,
  });
  await expect(adopt(h.context, { ...declared, account: 'user2' })).rejects.toThrow(
    /approved SSH route is fixed.*cannot change/u,
  );
  expect(h.world.opened).toBe(0);
});
