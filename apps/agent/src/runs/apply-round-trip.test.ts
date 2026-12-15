import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyPlan } from '@handspike/hub/src/apply/apply.js';
import type { ApplyContext } from '@handspike/hub/src/apply/apply.js';
import { nodeACheckout } from '@handspike/hub/src/apply/fixture.js';
import { planNode } from '@handspike/hub/src/apply/plan.js';
import type { NodePlan } from '@handspike/hub/src/apply/plan.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';
import type { RoundTrip } from './round-trip-fixture.js';

// The Hub's apply to a Node (ADR-0031) between the real Hub and the real Agent, over the Agent
// connection and HTTPS on the loopback: the Hub plans from what the Agent captured, pushes the
// plan, and finishes the apply at the Agent's reports. The Agent captures with the real providers
// in a scratch home.

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-apply-round-trip');
});

const owned = { '.gitconfig': '[user]\n', '.zshrc': 'export A=1\n' };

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

const behindOf = (trip: RoundTrip) => behindStore(trip.hub.database).get(node);
const runsOf = (trip: RoundTrip) => runStore(trip.hub.database).list(node);

test('an apply writes the owned files, and the report that ends the run clears the Node', async () => {
  const checkout = nodeACheckout(owned);
  const trip = await startRoundTrip(scratch, { fleet: checkout });
  try {
    const plan = await planned(trip, checkout);
    expect(plan.run).toHaveLength(2);
    const result = await applyPlan(applyContext(trip, checkout), plan);
    expect(result.kind).toBe('pushed');
    expect(behindOf(trip)?.reason).toBe('applying');

    await until(() => behindOf(trip) === undefined, 'the end report clears the Node');
    expect(readFileSync(join(trip.agent.home, '.zshrc'), 'utf8')).toBe(owned['.zshrc']);
    expect(readFileSync(join(trip.agent.home, '.gitconfig'), 'utf8')).toBe(owned['.gitconfig']);
    expect(runsOf(trip)).toHaveLength(1);
    expect(runsOf(trip)[0]?.operations.map(({ status }) => status)).toEqual([
      'completed',
      'completed',
    ]);
    // Nothing is left to do: a plan after the apply sends nothing.
    const after = await planned(trip, checkout);
    expect(after.run).toHaveLength(0);
  } finally {
    await stopRoundTrip(trip);
  }
});

test('a Node that was off when the Hub pushed is pushed to when its Agent returns and checks in', async () => {
  const checkout = nodeACheckout(owned);
  const trip = await startRoundTrip(scratch, { fleet: checkout });
  try {
    const plan = await planned(trip, checkout);
    await trip.stopAgent();
    const result = await applyPlan(applyContext(trip, checkout), plan);
    expect(result).toMatchObject({ behind: true, kind: 'not-pushed' });
    expect(behindOf(trip)?.reason).toBe('unreached');
    expect(existsSync(join(trip.agent.home, '.zshrc'))).toBe(false);

    // The Agent starts again; its check-in at start reports, and the Hub pushes.
    await trip.restartAgent();
    await until(() => behindOf(trip) === undefined, 'the Node is cleared after its return');
    expect(readFileSync(join(trip.agent.home, '.zshrc'), 'utf8')).toBe(owned['.zshrc']);
    expect(runsOf(trip)).toHaveLength(2);
    expect(runsOf(trip).at(-1)?.endedAt).toBeDefined();
  } finally {
    await stopRoundTrip(trip);
  }
});

test('a failed operation is pushed again at a later report, and not by the report that ends its run', async () => {
  const checkout = nodeACheckout({ '.zshrc': owned['.zshrc'] });
  const trip = await startRoundTrip(scratch, { fleet: checkout });
  const target = join(trip.agent.home, '.zshrc');
  try {
    // The plan is made over one file, and someone changes it before the apply: the operation
    // refuses a file it did not plan over, fails, and the Agent reports it so.
    writeFileSync(target, 'one text\n');
    await trip.agent.loop.checkInLogged();
    // The plan is made once the Hub holds what that check-in captured.
    await trip.agent.loop.idle();
    const plan = await planned(trip, checkout);
    expect(plan.run).toHaveLength(1);
    writeFileSync(target, 'another text\n');
    expect((await applyPlan(applyContext(trip, checkout), plan)).kind).toBe('pushed');

    await until(() => behindOf(trip)?.reason === 'incomplete', 'the Node is marked incomplete');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    expect(runsOf(trip)).toHaveLength(1);
    expect(runsOf(trip)[0]?.operations[0]?.status).toBe('failed');

    // The Agent's next check-in captures the file as it now is, and the Hub plans over that and pushes again.
    // Half the Agent's reporting interval has passed on the Hub's clock, as it has by the next check-in.
    trip.hub.advanceClock(450_000);
    trip.agent.timers.fire('check-in');
    await until(() => behindOf(trip) === undefined, 'the second run clears the Node');
    expect(runsOf(trip)).toHaveLength(2);
    expect(readFileSync(target, 'utf8')).toBe(owned['.zshrc']);
  } finally {
    await stopRoundTrip(trip);
  }
});
