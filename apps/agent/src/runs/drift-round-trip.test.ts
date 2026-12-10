import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DriftSnapshot } from '@handspike/api/drift.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';
import type { LiveAgent, RoundTrip } from './round-trip-fixture.js';

// Drift between the real Hub and the real Agent, over HTTP on the loopback (ADR-0032, ADR-0043):
// each completed operation leaves its recorded form in the Agent's kept store, each scheduled
// check-in made while no run is held re-checks every thing kept and reports those that no longer
// hold as the report's drift snapshot, and the Hub answers the latest snapshot in its state
// request, as `handspike state` reads it.

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-drift-round-trip');
});

const secret = 'example-secret-value';

// A `files.file` operation that writes `~/<name>` in the scratch home.
const writeFile = (name: string, content: string): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 2,
  id: `files.file:~/${name}`,
  inputs: { content, path: `~/${name}`, replaces: null },
  requires: [],
});

const skillDir = '~/.claude/skills/demo';
const skillThing = `skills.folder:${skillDir}`;

// A `skills.folder` operation on the `demo` skill of Claude Code, installing or removing it.
const skill = (state: 'present' | 'absent'): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'skills.folder',
  formulaVersion: 3,
  id: skillThing,
  inputs:
    state === 'present'
      ? {
          dir: skillDir,
          files: { 'SKILL.md': Buffer.from('# demo\n').toString('base64') },
          name: 'demo',
          state,
        }
      : { dir: skillDir, name: 'demo', state },
  requires: [],
});

const settingsPath = '~/.config/demo/settings.json';
const secretKey = ['env', 'API_TOKEN'];
const secretThing = `settings.key:${JSON.stringify([settingsPath, secretKey])}`;

// A `settings.key` operation that sets a secret-named key to `example-secret-value`.
const setSecret: RunOperation = {
  attended: false,
  barrier: false,
  formula: 'settings.key',
  formulaVersion: 2,
  id: secretThing,
  inputs: { format: 'json', key: secretKey, path: settingsPath, value: secret },
  requires: [],
};

// Pushes `operations` as one run and waits until it has ended on the Hub with each completed, and
// the Agent is idle.
async function completeRun(trip: RoundTrip, operations: readonly RunOperation[]): Promise<void> {
  const run: RunIdentity = await trip.hub.push(operations);
  await until(() => trip.hub.record(run).endedAt !== undefined, 'the Hub holds the run as ended');
  await trip.agent.queue.idle();
  await trip.agent.loop.idle();
  expect(trip.hub.record(run).operations.map(({ status }) => status)).toEqual(
    operations.map(() => 'completed'),
  );
}

// Fires the Agent's scheduled check-in and gives the drift snapshot its report carried.
async function scheduledCheckIn(agent: LiveAgent): Promise<DriftSnapshot> {
  const before = agent.sent.length;
  agent.timers.fire('check-in');
  await agent.loop.idle();
  const reports = agent.sent.slice(before);
  expect(reports.length).toBeGreaterThan(0);
  const drift = reports.at(-1)?.drift;
  if (drift === undefined) {
    throw new Error('The scheduled check-in reported no drift snapshot.');
  }
  return drift;
}

const keptThings = (agent: LiveAgent): string[] => (agent.kept?.all() ?? []).map((r) => r.thing);

test('a file changed by hand after its run completed is reported as drift, and the Hub answers it', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent, hub } = trip;
  const thing = 'files.file:~/drifty';
  try {
    await completeRun(trip, [writeFile('drifty', 'as written\n')]);
    expect(keptThings(agent)).toEqual([thing]);

    // Everything kept holds: the snapshot is empty, and so is the Hub's.
    const holding = await scheduledCheckIn(agent);
    expect(holding).toMatchObject({ omitted: 0, things: [] });
    const quiet = await hub.cli().state();
    expect(quiet.drift).toMatchObject({ checkedAt: holding.checkedAt, omitted: 0, things: [] });
    expect(quiet.drift?.heardAt).toEqual(expect.any(String));

    // The file is changed by hand; the next scheduled check-in names it as drifted.
    writeFileSync(join(agent.home, 'drifty'), 'changed by hand\n');
    const drifted = await scheduledCheckIn(agent);
    expect(drifted.omitted).toBe(0);
    expect(drifted.things).toEqual([
      {
        detail: expect.stringContaining('found'),
        formula: 'files.file',
        formulaVersion: 2,
        outcome: 'drifted',
        since: drifted.checkedAt,
        thing,
      },
    ]);

    const state = await hub.cli().state();
    expect(state.drift?.checkedAt).toBe(drifted.checkedAt);
    expect(state.drift?.things).toEqual([
      {
        detail: drifted.things[0]?.detail,
        formula: 'files.file',
        formulaVersion: 2,
        heardAt: expect.any(String),
        outcome: 'drifted',
        since: drifted.checkedAt,
        thing,
      },
    ]);
    expect(Number.isNaN(Date.parse(state.drift?.things[0]?.heardAt ?? ''))).toBe(false);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

test('a thing an operation removed is retired, so the next snapshot does not name it', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent, hub } = trip;
  try {
    await completeRun(trip, [skill('present')]);
    expect(keptThings(agent)).toEqual([skillThing]);
    expect(readFileSync(join(agent.home, '.claude/skills/demo/SKILL.md'), 'utf8')).toBe('# demo\n');

    // The removal retires what was kept. Kept still, its folder, now gone, would be drift.
    await completeRun(trip, [skill('absent')]);
    expect(readdirSync(join(agent.home, '.claude/skills'))).toEqual([]);
    expect(keptThings(agent)).toEqual([]);

    const snapshot = await scheduledCheckIn(agent);
    expect(snapshot).toMatchObject({ omitted: 0, things: [] });
    expect((await hub.cli().state()).drift?.things).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

test('a secret value set by an operation reaches neither the kept store nor a report', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent, hub } = trip;
  const settingsFile = join(agent.home, '.config/demo/settings.json');
  try {
    await completeRun(trip, [setSecret]);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      env: { API_TOKEN: secret },
    });

    // The thing is kept with a fingerprint in place of the value, and it holds.
    const rows = agent.kept?.all() ?? [];
    expect(rows.map(({ thing }) => thing)).toEqual([secretThing]);
    expect(rows[0]?.unchecked).toBeUndefined();
    expect(rows[0]?.recorded).toMatchObject({
      value: expect.stringMatching(/^<redacted [0-9a-f]{8}>$/u),
    });
    expect((await scheduledCheckIn(agent)).things).toEqual([]);

    // Changed by hand to another secret, it drifts, and the report shows only fingerprints.
    const other = 'example-other-secret';
    writeFileSync(settingsFile, JSON.stringify({ env: { API_TOKEN: other } }));
    const drifted = await scheduledCheckIn(agent);
    expect(drifted.things.map(({ outcome, thing }) => ({ outcome, thing }))).toEqual([
      { outcome: 'drifted', thing: secretThing },
    ]);
    expect(drifted.things[0]?.detail).toMatch(/<redacted [0-9a-f]{8}>/u);
    expect(JSON.stringify((await hub.cli().state()).drift)).not.toContain(other);

    // Neither value is in the kept store, read through it or as the bytes of its files, nor in any
    // report the Agent sent.
    const keptText = JSON.stringify(agent.kept?.all());
    const keptFolder = join(scratch, 'agent', 'kept');
    const keptBytes = readdirSync(keptFolder)
      .map((name) => readFileSync(join(keptFolder, name)).toString('latin1'))
      .join('');
    const reports = JSON.stringify(agent.sent);
    for (const value of [secret, other]) {
      expect(keptText).not.toContain(value);
      expect(keptBytes).not.toContain(value);
      expect(reports).not.toContain(value);
    }
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

// Whether the process `pid` is still running.
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a drift probe that stalls past the bound is stopped, so a later check-in re-checks again', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent } = trip;
  const program = join(agent.home, '.local/bin/mise');
  const marker = join(agent.home, 'probe.pid');
  let pid: number | undefined;
  try {
    mkdirSync(join(agent.home, '.local/bin'), { recursive: true });
    writeFileSync(program, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const installMise: RunOperation = {
      attended: false,
      barrier: false,
      formula: 'installer.tool',
      formulaVersion: 2,
      id: 'installer.tool:mise',
      inputs: { tool: 'mise' },
      requires: [],
    };
    await completeRun(trip, [installMise, writeFile('other', 'as written\n')]);
    expect((await scheduledCheckIn(agent)).things).toEqual([]);

    // mise now hangs when asked its version; the pass that asks passes its bound.
    writeFileSync(program, '#!/bin/sh\necho "$$" > "$HOME/probe.pid"\nexec /bin/sleep 120\n', {
      mode: 0o700,
    });
    agent.timers.fire('check-in');
    await until(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() !== '', 'mise ran');
    pid = Number(readFileSync(marker, 'utf8').trim());
    agent.timers.fire('drift-bound');
    await agent.loop.idle();
    const stalled = pid;
    await until(() => !running(stalled), 'the stalled mise stopped', 5000);

    // A later scheduled check-in re-checks again and finds the file changed by hand.
    writeFileSync(program, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(join(agent.home, 'other'), 'changed by hand\n');
    let things: DriftSnapshot['things'] = [];
    for (let attempt = 0; attempt < 20 && things.length === 0; attempt++) {
      const before = agent.sent.length;
      agent.timers.fire('check-in');
      // oxlint-disable-next-line eslint/no-await-in-loop -- one scheduled check-in at a time.
      await agent.loop.idle();
      things = agent.sent.slice(before).flatMap((report) => report.drift?.things ?? []);
    }
    expect(things.map(({ outcome, thing }) => `${thing} ${outcome}`)).toEqual([
      'files.file:~/other drifted',
    ]);
  } finally {
    if (pid !== undefined && running(pid)) {
      process.kill(pid, 'SIGTERM');
    }
    await stopRoundTrip(trip);
  }
}, 60_000);
