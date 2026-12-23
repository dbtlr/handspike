import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { scriptedApt } from '@handspike/engine/packages/apt-fixture.js';
import { hub as application } from '@handspike/hub/src/application.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

const file = 'layers/base/packages.yaml';
const recipe = (optIn: boolean) =>
  `inventory: false\napt: {elevation: user}\nitems: [{manager: apt, name: example, version: ">=18 <19", autoUpdate: ${optIn}}]\n`;
const declared = (library: string) =>
  `inventory: false\napt: {elevation: user}\nitems:\n  - {manager: apt, name: example, version: ">=18 <19", autoUpdate: true}\n  - {manager: apt, name: libexample, ${library}}\n`;

test('only an acknowledged apply grants upgrades, and the disconnected Agent reconciles once before opt-out', async () => {
  const scratch = makeScratchDirectory('auto-');
  const apt = scriptedApt();
  apt.install('example', '18.1');
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml':
      'name: node-a\nos: debian\ngrants: [apply]\npackageUpdateInterval: 60\n',
    'layers/base/packages.yaml': recipe(true),
  });
  let instant = Date.now();
  const trip = await startRoundTrip(scratch, {
    agentClock: () => new Date(instant),
    drift: true,
    fleet,
    programs: apt.programs,
  });
  const { hub } = trip;
  const cli = hub.cli();
  const tick = async () => {
    instant += 60000;
    trip.agent.timers.fire('check-in');
    await trip.agent.loop.idle();
  };
  const plan = async () => {
    const p = await cli.plan();
    if (p.outcome !== 'planned') {
      throw new Error(JSON.stringify(p));
    }
    return p;
  };
  const apply = async () => {
    const result = await cli.apply((await plan()).digest);
    if (result.outcome !== 'pushed') {
      throw new Error(JSON.stringify(result));
    }
    await until(() => hub.record(result.run).endedAt !== undefined, 'apply ended');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
  };
  try {
    await tick();
    expect(apt.changesSince()).toEqual([]);
    await apply();
    expect((await plan()).plan.run).toEqual([]);
    await trip.stopAgent();
    await trip.restartAgent();
    hub.pauseRequests(true);
    hub.cutConnection();
    await until(() => !hub.links.openForCalls(node), 'disconnected');
    apt.state.published.set('example', '18.2');
    await tick();
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    apt.state.published.set('example', '19');
    await tick();
    await tick();
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    hub.resumeRequests();
    trip.agent.loop.reportNow();
    await trip.agent.loop.idle();
    await until(() => hub.links.openForCalls(node), 'reconnected');
    const before = await plan();
    expect(before.plan.run).toEqual([]);
    expect(before.plan.held).toHaveLength(1);
    expect(runStore(hub.database).list(node)).toHaveLength(1);
    writeFileSync(join(fleet, file), recipe(false));
    expect((await plan()).plan.run.map((r) => r.operation.id)).toEqual(['packages.updates:policy']);
    await apply();
    await trip.stopAgent();
    await trip.restartAgent();
    apt.state.published.set('example', '18.3');
    await tick();
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    const mock = mockProcess({
      argv: ['node', 'activity', node, '--database', join(scratch, 'hub.db')],
    });
    expect(await application.run({ process: mock }), mock.stderr.text).toBe(0);
    const events = JSON.parse(mock.stdout.text) as { source: string; event: string }[];
    expect(events.filter((event) => event.source === 'agent')).toMatchObject([
      { event: 'started', from: ['18.1'] },
      { event: 'completed', to: ['18.2'] },
      { candidate: '19', event: 'held' },
      { event: 'cleared' },
    ]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60000);

test('a disconnected Agent holds an upgrade that would move another declared package beyond its applied permission', async () => {
  const scratch = makeScratchDirectory('peers-');
  const apt = scriptedApt();
  apt.install('example', '18.1');
  apt.install('libexample', '18.1', { mark: 'auto' });
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml':
      'name: node-a\nos: debian\ngrants: [apply]\npackageUpdateInterval: 60\n',
    'layers/base/packages.yaml': declared('version: ">=18 <19", autoUpdate: true'),
  });
  let instant = Date.now();
  const trip = await startRoundTrip(scratch, {
    agentClock: () => new Date(instant),
    drift: true,
    fleet,
    programs: apt.programs,
  });
  const { hub } = trip;
  const cli = hub.cli();
  const tick = async () => {
    instant += 60000;
    trip.agent.timers.fire('check-in');
    await trip.agent.loop.idle();
  };
  const offer = (client: string, library: string) => {
    apt.state.published.set('example', client).set('libexample', library);
    apt.state.moves.set(`example=${client}`, new Map([['libexample', library]]));
  };
  const installed = () =>
    ['example', 'libexample'].map((name) => apt.state.packages.get(name)?.version);
  try {
    await tick();
    const planned = await cli.plan();
    if (planned.outcome !== 'planned') {
      throw new Error(JSON.stringify(planned));
    }
    const pushed = await cli.apply(planned.digest);
    if (pushed.outcome !== 'pushed') {
      throw new Error(JSON.stringify(pushed));
    }
    await until(() => hub.record(pushed.run).endedAt !== undefined, 'apply ended');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    hub.pauseRequests(true);
    hub.cutConnection();
    await until(() => !hub.links.openForCalls(node), 'disconnected');
    // An edit on the Hub changes no permission the Node received.
    writeFileSync(join(fleet, file), declared('version: latest, autoUpdate: true'));
    offer('18.2', '19');
    await tick();
    expect(installed()).toEqual(['18.1', '18.1']);
    offer('18.3', '18.3');
    await tick();
    expect(installed()).toEqual(['18.3', '18.3']);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60000);

test('the daily check covers background availability across restarts, while local changes invalidate old evidence', async () => {
  const scratch = makeScratchDirectory('check-');
  const apt = scriptedApt();
  apt.install('example', '18.1');
  apt.state.index.set('example', '18.2');
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/packages.yaml':
      'inventory: false\nitems: [{manager: apt, name: example, version: ">=18 <19"}]\n',
  });
  let instant = Date.now();
  const trip = await startRoundTrip(scratch, {
    agentClock: () => new Date(instant),
    drift: true,
    fleet,
    programs: apt.programs,
  });
  const tick = async () => {
    trip.agent.timers.fire('check-in');
    await trip.agent.loop.idle();
  };
  const checks = () => apt.state.runs.filter((call) => call.startsWith('apt-cache'));
  try {
    expect(checks()).toHaveLength(1);
    apt.state.index.set('example', '19');
    instant += 86399000;
    await trip.stopAgent();
    await trip.restartAgent();
    await tick();
    expect(checks()).toHaveLength(1);
    expect(await trip.hub.cli().state()).toMatchObject({
      packages: { apt: { rows: [{ candidate: '18.2' }] } },
    });
    instant += 1000;
    await tick();
    expect(checks()).toHaveLength(2);
    expect(await trip.hub.cli().state()).toMatchObject({
      packages: { apt: { rows: [{ candidate: '19' }] } },
    });
    apt.install('example', '18.2');
    apt.state.index.set('example', '18.2');
    await tick();
    expect(await trip.hub.cli().state()).toMatchObject({
      packages: { apt: { rows: [{ candidate: '18.2', outdated: false }] } },
    });
    apt.state.index.set('example', '18.3');
    const refreshed = await trip.hub.links.call(node, 'inventory', undefined, { timeoutMs: 5000 });
    expect(refreshed).toMatchObject({ status: 200 });
    expect(await trip.hub.cli().state()).toMatchObject({
      packages: { apt: { rows: [{ candidate: '18.3', outdated: true }] } },
    });
    apt.state.index.set('example', '18.4');
    trip.hub.pauseRequests();
    const failed = await trip.hub.links.call(node, 'inventory', undefined, { timeoutMs: 5000 });
    expect(failed).toMatchObject({ status: 503 });
    trip.hub.resumeRequests();
    expect(await trip.hub.cli().state()).toMatchObject({
      packages: { apt: { rows: [{ candidate: '18.3' }] } },
    });
    expect(apt.changesSince()).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60000);
