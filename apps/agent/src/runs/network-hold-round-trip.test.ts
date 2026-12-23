import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newRunIdentity } from '@handspike/api/identity.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { pairingProof, readAgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import { adopt } from '@handspike/hub/src/adoption/adopt.js';
import type { AdoptionContext } from '@handspike/hub/src/adoption/adopt.js';
import type { Declaration } from '@handspike/hub/src/adoption/declaration.js';
import { adoptionFormulas } from '@handspike/hub/src/adoption/formulas.js';
import { hub as hubCommands } from '@handspike/hub/src/application.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { readActivity } from '@handspike/hub/src/database/activity.js';
import { networkHold } from '@handspike/hub/src/database/network-hold.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { sshRoutes } from '@handspike/hub/src/database/ssh-routes.js';
import { recoveryLogin } from '@handspike/hub/src/network/ssh.js';
import { afterOpenForCalls } from '@handspike/hub/src/runs/links.js';
import type { SshConnect } from '@handspike/hub/src/ssh/connection.js';
import { knownHostsLines, knownHostsName } from '@handspike/hub/src/ssh/known-hosts.js';
import { hubTrustAnchor } from '@handspike/hub/src/store/trust-anchor.js';
import { hubBuilds } from '@handspike/hub/src/update/builds.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, onTestFinished, test } from 'vite-plus/test';

import {
  node,
  now,
  pairOnHub,
  startRoundTrip,
  stopRoundTrip,
  until,
} from './round-trip-fixture.js';
import type { NodePart, RoundTrip } from './round-trip-fixture.js';

// The ways an Agent can hold after a network change that its Hub knows nothing of, with the real Hub
// and the real Agent: docs/network-recovery.md, "Recover a hold the Hub did not record".

async function fixture(scripts = '') {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/scripts.yaml': `route: {changesNetwork: true, check: test -f route || exit 1, apply: touch route}\n${scripts}`,
  });
  const scratch = makeScratchDirectory('agent-hold');
  let trip = await startRoundTrip(scratch, { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  return {
    path: join(scratch, 'hub.db'),
    scratch,
    startAgain: async (resume?: NodePart) => {
      trip = await startRoundTrip(scratch, { drift: true, fleet, ...(resume && { resume }) });
      return trip;
    },
    trip,
  };
}

async function planned({ hub }: RoundTrip) {
  const plan = await hub.cli().plan();
  if (plan.outcome !== 'planned') {
    throw new Error(JSON.stringify(plan));
  }
  return plan;
}

const settled = async ({ agent }: RoundTrip) => {
  await agent.queue.idle();
  await agent.loop.idle();
};

/** Applies the network change and fails its connection check, so both sides hold. */
async function failNetworkChange(trip: RoundTrip) {
  trip.onCall = async (call, serve) =>
    call.name === 'network' && (call.body as { action: string }).action === 'check'
      ? { body: { code: 'network_held' }, status: 409 }
      : serve(call);
  const { digest } = await planned(trip);
  await trip.hub.cli().apply(digest, { approveNetwork: true });
  await settled(trip);
  trip.onCall = undefined;
  expect(networkHold(trip.hub.database, node)).toMatchObject({ phase: 'failed' });
  expect(trip.agent.queue.networkHeld()).toBe(true);
}

/** Every status command shows the hold, and only a fresh check and a fresh approval clear it. */
async function expectRecovery(trip: RoundTrip) {
  const { agent, hub } = trip;
  const holds = () => [networkHold(hub.database, node) !== null, agent.queue.networkHeld()];
  expect(holds()).toEqual([true, true]);
  expect(await hub.cli().state()).toMatchObject({
    networkHold: { operation: 'scripts.step:route' },
  });
  expect(readActivity(hub.database, node, 50)).toContainEqual(
    expect.objectContaining({ event: 'held', subject: 'network:recovery' }),
  );

  const before = await planned(trip);
  expect(before.plan.recovery).toMatchObject({ operation: 'scripts.step:route' });
  expect(await hub.cli().apply(before.digest, { approveNetwork: true })).toMatchObject({
    outcome: 'not-pushed',
  });
  // A later report says the same, and settles nothing.
  agent.timers.fire('check-in');
  await agent.loop.idle();
  expect(holds()).toEqual([true, true]);

  expect(await hub.recovery.verify(node)).toMatchObject({ outcome: 'verified' });
  expect(holds()).toEqual([true, true]);
  const fresh = await planned(trip);
  expect(await hub.cli().apply(fresh.digest)).toMatchObject({ outcome: 'not-pushed' });
  expect(holds()).toEqual([true, true]);
  expect(await hub.cli().apply(fresh.digest, { approveNetwork: true })).not.toMatchObject({
    outcome: 'not-pushed',
  });
  await settled(trip);
  expect(holds()).toEqual([false, false]);
  expect(await hub.cli().state()).not.toHaveProperty('networkHold');
}

test('a Hub restored from before a failed network change takes up the hold of its Agent', async () => {
  const { path, startAgain, trip } = await fixture();
  const copy = `${path}.copy`;
  trip.hub.database.run('VACUUM INTO ?', [copy]);
  await failNetworkChange(trip);
  const { pairing } = trip.hub;
  await stopRoundTrip(trip);
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  copyFileSync(copy, path);
  const mock = mockProcess({ argv: ['store', 'confirm-restore', '--database', path] });
  expect(await hubCommands.run({ process: mock }), mock.stderr.text).toBe(0);

  const restored = await startAgain(pairing);
  expect(networkHold(restored.hub.database, node)?.detail).toContain('did not record');
  // The Hub never applied that change, so the hold does not make the Node owe it anything.
  expect((await restored.hub.cli().state()).behind).toBeNull();
  await expectRecovery(restored);
}, 60_000);

test('a restored Hub takes up a hold beside a run it was pushing at the copy, and both end', async () => {
  const { path, startAgain, trip } = await fixture();
  const { database, pairing } = trip.hub;
  const run = newRunIdentity();
  const { log } = trip.agent.sent.at(-1)!;
  runStore(database).recordPending(node, run, log.identity, [], now());
  const copy = `${path}.copy`;
  database.run('VACUUM INTO ?', [copy]);
  runStore(database).recordRefused(run, 'unreached', 'It never left.', now());
  await failNetworkChange(trip);
  await stopRoundTrip(trip);
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  copyFileSync(copy, path);
  const mock = mockProcess({ argv: ['store', 'confirm-restore', '--database', path] });
  expect(await hubCommands.run({ process: mock }), mock.stderr.text).toBe(0);

  const restored = await startAgain(pairing);
  const { hub } = restored;
  const outcome = () => hub.record(run).outcome;
  const connect = afterOpenForCalls({
    ...hub,
    updates: { afterOpenForCalls: async () => {} },
    warn: () => {},
  });
  // An Agent at another version refuses to withdraw the run, so it stays open beside the hold.
  restored.onCall = async (call, serve) =>
    call.name === 'withdraw' ? { body: {}, status: 426 } : serve(call);
  await connect(node);
  expect(outcome()).toBe('unanswered');
  expect((await hub.cli().state()).networkHold).toMatchObject({ operation: 'scripts.step:route' });
  const { digest } = await planned(restored);
  expect(await hub.cli().apply(digest, { approveNetwork: true })).toMatchObject({
    outcome: 'not-pushed',
    refusal: { detail: expect.stringContaining('verify-network') },
  });
  expect((await hub.recovery.verify(node)).detail).toContain('node update');

  // After `node update` the Agent is at the Hub's version, and its connection opens again.
  restored.onCall = undefined;
  await connect(node);
  expect(outcome()).toBe('withdrawn');
  await expectRecovery(restored);
}, 60_000);

test('a new Hub takes up the hold of an Agent that pairs with it', async () => {
  const { path, startAgain, trip } = await fixture();
  await failNetworkChange(trip);
  await stopRoundTrip(trip);
  for (const suffix of ['', '-wal', '-shm', '.store-key', '.trust']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  await expectRecovery(await startAgain());
}, 60_000);

test('a log conflict just after the Agent records its hold leaves a hold on both sides', async () => {
  const { trip } = await fixture();
  let conflicts = 0;
  trip.onReport = async (report, deliver) => {
    const changing = report.entries.some(
      ({ payload }) => (payload as { phase?: string }).phase === 'changing',
    );
    if (changing && conflicts === 0) {
      conflicts += 1;
      return { kind: 'conflict' };
    }
    return deliver(report);
  };
  const { digest } = await planned(trip);
  await trip.hub.cli().apply(digest, { approveNetwork: true });
  await settled(trip);
  expect(conflicts).toBe(1);
  await expectRecovery(trip);
}, 60_000);

/**
 * The Hub's side of adopting the machine of `node` over a scripted SSH connection whose Agent holds
 * the pairing `part` already. Every formula but the pairing's finds its work done, and `agent.service`
 * fails while `serviceFails` says so.
 */
function adoption(database: AdoptionContext['database'], scratch: string, part: NodePart) {
  const world = { logins: 0, serviceFails: true };
  const home = join(scratch, 'machine');
  const state = join(home, '.local/state/handspike-agent/state');
  const hubOrigin = 'https://hub.example.com:7420';
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, 'credentials.json'),
    JSON.stringify({
      agent_credential: part.agentCredential,
      hub_credential_sha256: part.hubCredentialSha256,
      hub_origin: hubOrigin,
      node,
    }),
  );
  const machine = scriptedExecutor(home);
  const connect: SshConnect = async ({ hostKeys, identity, port }, _login, options) => {
    world.logins += 1;
    writeFileSync(
      options.knownHostsFile,
      knownHostsLines(knownHostsName(identity, port), hostKeys),
    );
    return {
      close: async () => {},
      copy: 'login',
      executor: async () => ({
        ...machine,
        pairingProof: async (folder: string, challenge: string) => {
          const store = await readAgentStore(machine, folder);
          return store.kind === 'paired' ? pairingProof(challenge, store.node, store) : null;
        },
      }),
      installed: join(home, 'handspike-agent'),
      target: 'linux-x64',
    };
  };
  const formulas = [...adoptionFormulas].map(([name, formula]): [string, Formula] => [
    name,
    name === 'agent.pairing'
      ? formula
      : {
          ...formula,
          apply: async () => ({ detail: 'the connection was lost', ok: false }),
          check: () => name !== 'agent.service' || !world.serviceFails,
          probe: async () => ({ found: {}, known: true }),
        },
  ]);
  const version = '0.5.2';
  const builds = join(scratch, 'builds');
  mkdirSync(join(builds, version), { recursive: true });
  writeFileSync(join(builds, version, 'handspike-agent-linux-x64'), 'agent build');
  const context: AdoptionContext = {
    builds: hubBuilds(builds, version),
    connect,
    connectionsFolder: join(scratch, 'c'),
    database,
    formulas: new Map(formulas),
    hubKey: { keyFile: join(scratch, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA handspike-hub' },
    knownHostsFile: join(scratch, 'known_hosts'),
    now,
    version,
  };
  const declaration: Declaration = {
    account: 'user',
    address: '192.0.2.10',
    agentPort: 7421,
    bootstrap: { account: 'user', password: 'bootstrap-password' },
    hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMachineKey'],
    hubOrigin,
    node,
    port: 22,
    serverPattern: false,
    system: 'linux',
  };
  return { adopt: async () => adopt(context, declaration), context, world };
}

test('a hold taken up after an adoption that did not finish is cleared once node adopt finishes it', async () => {
  const { path, scratch, startAgain, trip } = await fixture();
  await failNetworkChange(trip);
  await stopRoundTrip(trip);
  for (const suffix of ['', '-wal', '-shm', '.store-key', '.trust']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  // The adoption pairs and starts the Agent with a new Hub, then loses its connection.
  const fresh = openDatabase(path);
  await hubTrustAnchor(fresh, runOpenssl);
  const part = pairOnHub(fresh, node, now());
  const first = await adoption(fresh, scratch, part).adopt();
  expect(first.operations.at(-1)).toMatchObject({ formula: 'agent.service', status: 'failed' });
  fresh.close();

  const held = await startAgain(part);
  const { database, recovery } = held.hub;
  const again = adoption(database, scratch, part);
  held.hub.checkSsh = recoveryLogin(again.context);
  const hold = networkHold(database, node);
  expect(hold).toMatchObject({ checks: 'adoption', phase: 'failed' });
  expect(await recovery.verify(node)).toEqual({
    detail: expect.stringMatching(/managed account of node-a is missing.*node adopt/u),
    outcome: 'held',
  });

  again.world.serviceFails = false;
  const second = await again.adopt();
  expect(second.operations.every(({ status }) => status === 'completed')).toBe(true);
  expect(sshRoutes(database).get(node)?.managedAccount).toBe('user');
  expect(networkHold(database, node)).toEqual(hold);
  expect(held.agent.queue.networkHeld()).toBe(true);
  again.world.logins = 0;
  await expectRecovery(held);
  expect(again.world.logins).toBe(1);
}, 60_000);

test('an Agent whose state was put back to its hold while a run was open holds on both sides', async () => {
  const { scratch, trip } = await fixture(
    `slow:
  check: test -f slow || exit 1
  apply: "touch slow.started; until test -f slow.go; do sleep 0.02; done; touch slow"
`,
  );
  await failNetworkChange(trip);
  const { hub } = trip;
  const [state, copy] = [join(scratch, 'agent'), join(scratch, 'agent.copy')];
  await trip.stopAgent();
  cpSync(state, copy, { recursive: true });
  await trip.restartAgent();
  await settled(trip);
  expect(await hub.recovery.verify(node)).toMatchObject({ outcome: 'verified' });
  await hub.cli().apply((await planned(trip)).digest, { approveNetwork: true });
  expect(networkHold(hub.database, node)).toBeNull();

  // The Node dies during the run that cleared the hold, and gets its disk back later.
  const file = (name: string) => join(trip.agent.home, name);
  await until(() => existsSync(file('slow.started')), 'the slow step works');
  hub.pauseRequests();
  const stopping = trip.stopAgent();
  writeFileSync(file('slow.go'), '');
  await stopping;
  hub.resumeRequests();
  expect(runStore(hub.database).inProgress(node)).toMatchObject({ carriedBy: 'agent' });
  rmSync(state, { recursive: true });
  cpSync(copy, state, { recursive: true });
  hub.advanceClock(120_000);
  await trip.restartAgent();
  await settled(trip);
  trip.agent.timers.fire('check-in');
  await settled(trip);
  await expectRecovery(trip);
}, 60_000);

test('state advises a repair only if a change does not finish by itself, while the change goes well', async () => {
  const { trip } = await fixture();
  const seen = new Map<string, string | undefined>();
  const look = async () => {
    const phase = networkHold(trip.hub.database, node)?.phase;
    if (phase !== undefined) {
      seen.set(phase, (await trip.hub.cli().state()).networkHold?.detail);
    }
  };
  trip.onReport = async (report, deliver) => {
    const outcome = await deliver(report);
    await look();
    return outcome;
  };
  trip.onCall = async (call, serve) => {
    await look();
    return serve(call);
  };
  await trip.hub.cli().apply((await planned(trip)).digest, { approveNetwork: true });
  await settled(trip);
  expect([...seen.keys()]).toEqual(expect.arrayContaining(['changing', 'verifying', 'passed']));
  for (const [phase, detail] of seen) {
    expect(detail, phase).toContain('If this does not finish by itself: Repair or revert');
  }
  expect(await trip.hub.cli().state()).not.toHaveProperty('networkHold');
}, 60_000);
