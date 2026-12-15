import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { applyPlan } from '@handspike/hub/src/apply/apply.js';
import type { ApplyContext } from '@handspike/hub/src/apply/apply.js';
import { nodeACheckout } from '@handspike/hub/src/apply/fixture.js';
import { planNode } from '@handspike/hub/src/apply/plan.js';
import type { NodePlan } from '@handspike/hub/src/apply/plan.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import type { LocalLog } from '../state/log.js';
import { node, pairOnHub, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';
import type { AgentAnswer, AgentCall, RoundTrip } from './round-trip-fixture.js';

// The Hub's calls over the Agent connection (ADR-0054) between the real Hub and the real Agent: what
// the Hub records, and what the Agent logs, when the Node has no connection, when the connection is
// cut at each point of a run call, when a call gets no answer in its wait, and when the pairing
// changes under an open connection.

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-connection-round-trip');
});

// A `files.file` operation that writes `~/<name>` in the scratch home.
const write = (name: string): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 3,
  id: `files.file:~/${name}`,
  inputs: { content: `${name}\n`, path: `~/${name}`, replaces: null },
  requires: [],
});

// The Agent's log entries for `run`, each as its event or `<operation> <status>`.
function agentStory(log: LocalLog, run: RunIdentity): string[] {
  return log.readSince(0, 10_000).flatMap(({ kind, payload }) => {
    const fields = payload as Record<string, unknown>;
    if (fields.run !== run) {
      return [];
    }
    return kind === 'run'
      ? [String(fields.event)]
      : [`${String(fields.operation)} ${String(fields.status)}`];
  });
}

// The place of the Agent's acceptance of `run` in its log.
function acceptanceOf(log: LocalLog, run: RunIdentity) {
  const entry = log
    .readSince(0, 10_000)
    .find(
      ({ kind, payload }) =>
        kind === 'run' &&
        (payload as { run?: string }).run === run &&
        (payload as { event?: string }).event === 'accepted',
    );
  return entry === undefined
    ? undefined
    : { digest: entry.digest, log: log.identity.identity, sequence: entry.sequence };
}

// Answers a call only once the connection it came on is gone, so the answer never arrives.
const afterTheCut = async (call: AgentCall, answer: AgentAnswer): Promise<AgentAnswer> => {
  if (!call.signal.aborted) {
    const closed = Promise.withResolvers<void>();
    call.signal.addEventListener('abort', () => closed.resolve(), { once: true });
    await closed.promise;
  }
  return answer;
};

// Waits until the Hub holds the Node's connection open for calls again.
const reconnected = async (trip: RoundTrip) =>
  until(() => trip.hub.links.openForCalls(node), 'the Agent connection is open for calls again');

const connectionsOf = (trip: RoundTrip) =>
  trip.hub.database
    .query<{ closed_at: string | null }, []>(
      'SELECT closed_at FROM agent_connection ORDER BY opened',
    )
    .all();

test('a run call cut before the Agent reads it is unanswered, and the Hub withdraws it on the next connection before any other run call', async () => {
  const trip = await startRoundTrip(scratch, { withdrawAttempts: 1 });
  try {
    let cut = false;
    trip.onCall = async (call, serve) => {
      if (call.name === 'run' && !cut) {
        cut = true;
        trip.hub.cutConnection();
        return afterTheCut(call, { status: 500 });
      }
      return serve(call);
    };
    const first = await trip.hub.pusher.pushRun(node, [write('first')]);
    expect(first).toMatchObject({ kind: 'pushed', outcome: 'unanswered' });
    const run = first.kind === 'pushed' ? first.run : ('' as RunIdentity);

    await reconnected(trip);
    const second = await trip.hub.push([write('second')]);
    // The withdrawal goes first on the new connection, then the next run call.
    expect(trip.agent.calls.filter((name) => name !== 'status')).toEqual([
      'run',
      'withdraw',
      'run',
    ]);
    expect(trip.hub.record(run)).toMatchObject({ outcome: 'withdrawn' });
    expect(trip.hub.record(run).operations.map(({ status }) => status)).toEqual(['skipped']);
    // The Agent never accepted the first run: its log holds only the withdrawal, and nothing ran.
    expect(agentStory(trip.agent.loop.log(), run)).toEqual(['withdrawn']);
    expect(existsSync(join(trip.agent.home, 'first'))).toBe(false);
    await until(() => trip.hub.record(second).endedAt !== undefined, 'the second run ends');
    expect(readFileSync(join(trip.agent.home, 'second'), 'utf8')).toBe('second\n');
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);

test('a run call cut after the Agent logged its acceptance is withdrawn as accepted at that entry, and each operation runs once', async () => {
  const trip = await startRoundTrip(scratch, { withdrawAttempts: 1 });
  const { agent, hub } = trip;
  try {
    // The Hub hears no report meanwhile, so only the withdrawal can tell it of the acceptance.
    hub.pauseRequests();
    let cut = false;
    trip.onCall = async (call, serve) => {
      const answer = await serve(call);
      if (call.name === 'run' && !cut) {
        cut = true;
        hub.cutConnection();
        return afterTheCut(call, answer);
      }
      return answer;
    };
    const pushed = await hub.pusher.pushRun(node, [write('one'), write('two')]);
    expect(pushed).toMatchObject({ kind: 'pushed', outcome: 'unanswered' });
    const run = pushed.kind === 'pushed' ? pushed.run : ('' as RunIdentity);
    const accepted = acceptanceOf(agent.loop.log(), run);
    expect(accepted).toBeDefined();

    await reconnected(trip);
    await hub.pusher.withdrawUnanswered(node);
    expect(hub.record(run)).toMatchObject({ accepted, outcome: 'accepted' });

    // The reports that went unanswered meanwhile wait to be sent again.
    await until(() => agent.timers.has('retry'), 'a report waits to be sent again');
    hub.resumeRequests();
    agent.timers.fire('retry');
    await until(() => hub.record(run).endedAt !== undefined, 'the Hub holds the run as ended');
    await agent.queue.idle();
    await agent.loop.idle();
    expect(hub.record(run).operations.map(({ status }) => status)).toEqual([
      'completed',
      'completed',
    ]);
    const told = agentStory(agent.loop.log(), run);
    for (const name of ['one', 'two']) {
      expect(told.filter((line) => line === `files.file:~/${name} working`)).toHaveLength(1);
      expect(told.filter((line) => line === `files.file:~/${name} completed`)).toHaveLength(1);
    }
    expect(told.filter((line) => line === 'withdrawn')).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);

test('a connection cut after the run completed and before its report: the report after the reconnect ends the run, and nothing runs twice', async () => {
  const trip = await startRoundTrip(scratch);
  const { agent, hub } = trip;
  try {
    const pushed: { run?: RunIdentity } = {};
    let paused = false;
    // Once the Hub holds the operation as working, it hears no more reports until the cut.
    hub.afterReport = () => {
      const { run: held } = pushed;
      if (!paused && held !== undefined && hub.record(held).operations[0]?.status === 'working') {
        paused = true;
        hub.pauseRequests();
      }
    };
    const run = await hub.push([write('once')]);
    pushed.run = run;
    await until(
      () => agentStory(agent.loop.log(), run).includes('ended'),
      'the Agent logs the run as ended',
    );
    await agent.loop.idle();
    // The Hub still holds the operation as working: the run's end has not reached it.
    expect(hub.record(run).operations[0]?.status).toBe('working');
    expect(hub.record(run).endedAt).toBeUndefined();

    hub.cutConnection();
    hub.resumeRequests();
    // No timer is fired: the report the reconnect brings is the one that ends the run.
    await until(() => hub.record(run).endedAt !== undefined, 'the Hub holds the run as ended');
    expect(hub.record(run).operations[0]?.status).toBe('completed');
    expect(agentStory(agent.loop.log(), run)).toEqual([
      'accepted',
      'files.file:~/once working',
      'files.file:~/once completed',
      'ended',
    ]);
    expect(agent.calls.filter((name) => name === 'run')).toHaveLength(1);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);

test('a run call that gets no answer in its wait closes the connection it was sent on', async () => {
  const trip = await startRoundTrip(scratch, { callTimeoutMs: 300, withdrawAttempts: 1 });
  try {
    trip.onCall = async (call, serve) =>
      call.name === 'run' ? afterTheCut(call, { status: 500 }) : serve(call);
    const started = Date.now();
    const pushed = await trip.hub.pusher.pushRun(node, [write('late')]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(pushed).toMatchObject({ kind: 'pushed', outcome: 'unanswered' });
    // The connection the call went on is recorded closed, and the Agent opens another.
    expect(connectionsOf(trip)[0]?.closed_at).not.toBeNull();
    await reconnected(trip);
    expect(connectionsOf(trip).length).toBeGreaterThan(1);
    const run = pushed.kind === 'pushed' ? pushed.run : ('' as RunIdentity);
    expect(agentStory(trip.agent.loop.log(), run)).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);

const applyContext = (trip: RoundTrip, checkout: string): ApplyContext => ({
  checkout,
  database: trip.hub.database,
  now: trip.hub.now,
  pushLocks: trip.hub.pushLocks,
  pusher: trip.hub.pusher,
});

// The operator's plan for the Node, which must be a plan.
async function planned(trip: RoundTrip, checkout: string): Promise<NodePlan> {
  const outcome = await planNode(applyContext(trip, checkout), node, 'operator');
  if (outcome.kind !== 'planned') {
    throw new Error(`The Hub made no plan: ${JSON.stringify(outcome.refusal)}`);
  }
  return outcome.plan;
}

test('an apply for a Node with no Agent connection pushes nothing and marks it behind; once the Agent connects and reports, the Hub pushes what it owes', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const trip = await startRoundTrip(scratch, { fleet: checkout });
  const target = join(trip.agent.home, '.zshrc');
  try {
    await trip.stopAgent();
    await until(() => !trip.hub.links.openForCalls(node), 'the Agent connection closes');
    const result = await applyPlan(applyContext(trip, checkout), await planned(trip, checkout));
    expect(result).toMatchObject({
      behind: true,
      kind: 'not-pushed',
      refusal: { kind: 'agent-refused', refusal: expect.stringContaining('Agent connection') },
    });
    const [refused] = runStore(trip.hub.database).list(node);
    expect(refused?.outcome).toBe('refused');
    expect(refused?.operations.map(({ status }) => status)).toEqual(['skipped']);
    expect(behindStore(trip.hub.database).get(node)).toMatchObject({ reason: 'unreached' });
    expect(existsSync(target)).toBe(false);

    // The Agent starts again and connects; its report has the Hub plan again and push, with no
    // command from anyone.
    const agent = await trip.restartAgent();
    await until(
      () => behindStore(trip.hub.database).get(node) === undefined,
      'the owed run clears the Node',
    );
    expect(readFileSync(target, 'utf8')).toBe('export A=1\n');
    const runs = runStore(trip.hub.database).list(node);
    expect(runs.map(({ outcome }) => outcome).toSorted()).toEqual(['accepted', 'refused']);
    // The Agent's log holds nothing of the refused run, and the owed run from its acceptance on.
    expect(agentStory(agent.loop.log(), refused?.run ?? ('' as RunIdentity))).toEqual([]);
    const owed = runs.find(({ outcome }) => outcome === 'accepted')?.run ?? ('' as RunIdentity);
    expect(agentStory(agent.loop.log(), owed)).toEqual([
      'accepted',
      'files.file:~/.zshrc working',
      'files.file:~/.zshrc completed',
      'ended',
    ]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);

test.each([
  [
    'revoked',
    (trip: RoundTrip) => {
      nodeCredentials(trip.hub.database).revoke(node, trip.hub.now());
    },
  ],
  [
    'replaced',
    (trip: RoundTrip) => {
      pairOnHub(trip.hub.database, node, trip.hub.now());
    },
  ],
])(
  'a Node whose pairing is %s while its old connection is open gets no call on it',
  async (_how, change) => {
    const trip = await startRoundTrip(scratch);
    try {
      change(trip);
      const pushed = await trip.hub.pusher.pushRun(node, [write('never')]);
      expect(pushed.kind === 'pushed' ? pushed.outcome : pushed.kind).not.toBe('accepted');
      const asked = await trip.hub.links.call(node, 'status', undefined, { timeoutMs: 2000 });
      expect(asked.kind).toBe('not-reached');
      expect(trip.agent.calls).toEqual([]);
      expect(connectionsOf(trip)[0]?.closed_at).not.toBeNull();
      expect(
        trip.agent.loop
          .log()
          .readSince(0, 10_000)
          .filter(({ kind }) => kind === 'run'),
      ).toEqual([]);
      expect(existsSync(join(trip.agent.home, 'never'))).toBe(false);
    } finally {
      await stopRoundTrip(trip);
    }
  },
  30_000,
);

// Every file under the scratch folder, a backup of the Hub's database among them, that holds
// `value` in any of its forms.
function filesHolding(trip: RoundTrip, value: string) {
  backUpDatabase(trip.hub.database, join(scratch, `hub-backup-${String(Date.now())}.db`));
  const scan = scanFolder(scratch, value);
  expect(scan.scanned).toEqual(expect.arrayContaining(['hub.db', 'agent/log/agent.db']));
  return scan.holding;
}

test('a sudo password pushed to a Node with no Agent connection, or in a run withdrawn, rests nowhere, and no later run carries it', async () => {
  const password = 'umber heron waits by the pier';
  const authorized: string[] = [];
  const trip = await startRoundTrip(scratch, {
    authorize: async (_base, given) => {
      authorized.push(given);
      return { reason: 'sudo-password-refused' };
    },
    withdrawAttempts: 1,
  });
  const { hub } = trip;
  try {
    // No connection: the status call a password needs never reaches the Agent, so nothing is
    // pushed, and the run is recorded as one that never reached it.
    await trip.stopAgent();
    await until(() => !hub.links.openForCalls(node), 'the Agent connection closes');
    expect(
      await hub.pusher.pushRun(node, [write('sudo-one')], { sudoPassword: password }),
    ).toMatchObject({ kind: 'pushed', outcome: 'refused' });
    expect(runStore(hub.database).list(node)).toMatchObject([
      { outcome: 'refused', refusal: expect.stringContaining('not open for calls') },
    ]);

    // A run carrying the password whose call is cut before the Agent reads it is withdrawn.
    const agent = await trip.restartAgent();
    const bodies: unknown[] = [];
    let cut = false;
    trip.onCall = async (call, serve) => {
      if (call.name === 'run') {
        bodies.push(call.body);
      }
      if (call.name === 'run' && !cut) {
        cut = true;
        hub.cutConnection();
        return afterTheCut(call, { status: 500 });
      }
      return serve(call);
    };
    const withheld = await hub.pusher.pushRun(node, [write('sudo-two')], {
      sudoPassword: password,
    });
    expect(withheld).toMatchObject({ kind: 'pushed', outcome: 'unanswered' });
    await reconnected(trip);
    const later = await hub.push([write('plain')]);
    const withdrawn = withheld.kind === 'pushed' ? withheld.run : ('' as RunIdentity);
    expect(hub.record(withdrawn).outcome).toBe('withdrawn');
    await until(() => hub.record(later).endedAt !== undefined, 'the later run ends');
    await agent.queue.idle();
    await agent.loop.idle();

    // The later run carried no password, and the Agent was never handed one.
    expect(bodies).toHaveLength(2);
    expect((bodies[1] as { sudoPassword?: string }).sudoPassword).toBeUndefined();
    expect(authorized).toEqual([]);
    expect(
      textsHolding(
        [JSON.stringify([agent.sent, runStore(hub.database).list(node), withheld])],
        password,
      ),
    ).toEqual([]);
    expect(filesHolding(trip, password)).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30_000);
