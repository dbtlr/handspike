import type { Report } from '@handspike/api/report.js';
import { hub as application } from '@handspike/hub/src/application.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { agentActivity } from './activity.js';
import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

async function readAsOperator(scratch: string) {
  const mock = mockProcess({ argv: ['node', 'activity', node, '--database', `${scratch}/hub.db`] });
  expect(await application.run({ process: mock }), mock.stderr.text).toBe(0);
  return JSON.parse(mock.stdout.text);
}

test('an apply and disconnected Agent work reach one operator audit once after a lost reply, restart and replay', async () => {
  const scratch = makeScratchDirectory('agent-activity');
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/files/.profile': 'export TOOL=1\n',
  });
  const trip = await startRoundTrip(scratch, { drift: true, fleet });
  const { agent, hub } = trip;
  try {
    const cli = hub.cli();
    const plan = await cli.plan();
    if (plan.outcome !== 'planned') {
      throw new Error(JSON.stringify(plan));
    }
    expect(await readAsOperator(scratch)).toEqual([]);
    const answer = await cli.apply(plan.digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(
      () => hub.record(answer.run).endedAt !== undefined && !behindStore(hub.database).get(node),
      'the Hub settles the apply',
    );
    await agent.queue.idle();
    await agent.loop.idle();
    const log = agent.loop.log();
    const statuses = log.runEntries(answer.run).filter((e) => e.kind === 'operation');
    const applied = await readAsOperator(scratch);
    expect(applied).toMatchObject([
      {
        change: { action: 'install', item: '~/.profile', provider: 'files' },
        event: 'planned',
        run: answer.run,
        source: 'operator',
        subject: 'files.file:~/.profile',
      },
      {
        event: 'working',
        occurredAt: statuses[0]?.occurredAt,
        run: answer.run,
        source: 'operator',
      },
      {
        event: 'completed',
        occurredAt: statuses[1]?.occurredAt,
        run: answer.run,
        subject: 'files.file:~/.profile',
      },
    ]);

    hub.pauseRequests(true);
    hub.cutConnection();
    await until(() => !hub.links.openForCalls(node), 'the Agent is disconnected');
    const local = agentActivity(log);
    const subject = 'packages.item:mise:node';
    const at = '2026-12-01T10:00:00.000Z';
    const later = '2026-12-01T10:01:00.000Z';
    const change = { candidate: '22.2', from: ['22.1'], reason: 'approved update' };
    for (let i = 0; i < 30; i += 1) {
      local.observeHold(subject, { ...change, reason: 'outside range' }, at);
    }
    local.observeHold(subject, { ...change, reason: 'release too recent' }, at);
    local.observeHold(subject, null, at);
    const first = local.begin(subject, change, at);
    local.finish(first, { event: 'failed', reason: 'verification failed' }, later);
    const second = local.begin(subject, change, at);
    local.finish(second, { event: 'completed', reason: 'verified', to: ['22.2'] }, later);
    const third = local.begin(subject, change, later);
    agent.loop.reportNow();
    await agent.loop.idle();
    expect(agent.timers.has('retry')).toBe(true);
    expect(await readAsOperator(scratch)).toEqual(applied);
    let lost: Report | undefined;
    trip.onReport = async (report, deliver) => {
      const result = await deliver(report);
      if (result.kind === 'recorded' && report.entries.some((e) => e.kind === 'activity')) {
        lost = report;
        return { kind: 'no-answer', reason: 'reply lost after commit' };
      }
      return result;
    };
    hub.resumeRequests();
    agent.timers.fire('retry');
    await agent.loop.idle();
    expect(lost?.entries).toHaveLength(8);
    expect(agent.timers.has('retry')).toBe(true);
    const beforeRestart = await readAsOperator(scratch);
    expect(beforeRestart).toHaveLength(11);
    await trip.stopAgent();
    let replayed = false;
    trip.onReport = async (report, deliver) => {
      if (!replayed && lost) {
        replayed = true;
        expect(await deliver(lost)).toMatchObject({ kind: 'recorded' });
      }
      return deliver(report);
    };
    await trip.restartAgent();
    expect(replayed).toBe(true);
    const audit = await readAsOperator(scratch);
    expect(audit.slice(0, 11)).toEqual(beforeRestart);
    expect(audit.slice(3)).toMatchObject([
      { event: 'held', node, occurredAt: at, source: 'agent', subject },
      { event: 'hold-changed', reason: 'release too recent' },
      { event: 'cleared' },
      { attempt: first.sequence, event: 'started', occurredAt: at },
      { attempt: first.sequence, event: 'failed', occurredAt: later },
      { attempt: second.sequence, event: 'started', occurredAt: at },
      { attempt: second.sequence, event: 'completed', occurredAt: later, to: ['22.2'] },
      { attempt: third.sequence, event: 'started' },
      { attempt: third.sequence, event: 'interrupted' },
    ]);
    expect(runStore(hub.database).list(node)).toHaveLength(1);
    expect(trip.agent.calls).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);
