import {
  symlinkSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { DriftSnapshot } from '@handspike/api/drift.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { sha256 } from '@handspike/engine/capture/files.js';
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
  formulaVersion: 3,
  id: `files.file:~/${name}`,
  inputs: { content, path: `~/${name}`, replaces: null },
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
  formulaVersion: 3,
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
  expect(
    trip.hub.record(run).operations.map(({ status }) => status),
    JSON.stringify(trip.hub.record(run).operations),
  ).toEqual(operations.map(() => 'completed'));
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
        formulaVersion: 3,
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
        formulaVersion: 3,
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
      target: { hash: expect.stringMatching(/^[0-9a-f]{64}$/u), kind: 'enforce' },
    });
    expect((await scheduledCheckIn(agent)).things).toEqual([]);

    // A change reports the state without identifying the value another writer supplied.
    const other = 'example-other-secret';
    writeFileSync(settingsFile, JSON.stringify({ env: { API_TOKEN: other } }));
    const drifted = await scheduledCheckIn(agent);
    expect(drifted.things.map(({ outcome, thing }) => ({ outcome, thing }))).toEqual([
      { outcome: 'drifted', thing: secretThing },
    ]);
    expect(drifted.things[0]?.detail).toBe('found {"present":true,"state":"drifted"}');
    writeFileSync(settingsFile, JSON.stringify({ env: { API_TOKEN: 'another-value' } }));
    expect((await scheduledCheckIn(agent)).things[0]?.detail).toBe(drifted.things[0]?.detail);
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

test('a thing whose formula was retired is reported as lost coverage, not drift, and nothing on the Node changes', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent, hub } = trip;
  const kept = agent.kept;
  if (kept === undefined) {
    throw new Error('The round trip keeps no desired state.');
  }
  const skill = join(agent.home, '.agents/skills/demo/SKILL.md');
  try {
    await completeRun(trip, [writeFile('steady', 'as written\n')]);
    // What an Agent from before the retirement kept: a skill folder that `skills.folder` reached,
    // and a thing of a formula this Agent neither holds nor knows as retired.
    mkdirSync(join(agent.home, '.agents/skills/demo'), { recursive: true });
    writeFileSync(skill, 'a skill\n');
    const at = '2026-12-01T00:00:00.000Z';
    const retiredThing = 'skills.folder:~/.agents/skills/demo';
    kept.apply(
      retiredThing,
      { formula: 'skills.folder', formulaVersion: 4, kind: 'record', recorded: { sha: 'abc' } },
      at,
    );
    kept.apply(
      'vendor.thing:x',
      { formula: 'vendor.thing', formulaVersion: 1, kind: 'record', recorded: { x: 1 } },
      at,
    );

    const first = await scheduledCheckIn(agent);
    // The unknown formula is not retired: it is reported as a version lost, as before.
    expect(first.things.map(({ reason, thing }) => ({ reason, thing }))).toEqual([
      { reason: 'formula-version-lost', thing: 'vendor.thing:x' },
    ]);
    expect(first.retired).toEqual({
      omitted: 0,
      things: [
        {
          formula: 'skills.folder',
          formulaVersion: 4,
          since: first.checkedAt,
          thing: retiredThing,
        },
      ],
    });

    // The operator sees the lost coverage in the state answer, apart from drift.
    const state = await hub.cli().state();
    expect(state.drift?.things.map(({ thing }) => thing)).toEqual(['vendor.thing:x']);
    expect(state.drift?.retired).toEqual({
      omitted: 0,
      things: [
        {
          formula: 'skills.folder',
          formulaVersion: 4,
          heardAt: expect.any(String),
          since: first.checkedAt,
          thing: retiredThing,
        },
      ],
    });

    // A later check-in names it again from when it was first found, and the Node is untouched:
    // the skill is as it was, and the Agent keeps what it kept.
    const second = await scheduledCheckIn(agent);
    expect(second.retired?.things[0]?.since).toBe(first.checkedAt);
    expect(readFileSync(skill, 'utf8')).toBe('a skill\n');
    expect(kept.all().find(({ thing }) => thing === retiredThing)?.recorded).toEqual({
      sha: 'abc',
    });
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);

test('a conversion replaces the drift check and removing the entry retires it', async () => {
  const trip = await startRoundTrip(scratch, { drift: true });
  const { agent } = trip;
  try {
    const write = writeFile('entry', 'original');
    await completeRun(trip, [write]);
    const link = {
      ...write,
      formula: 'files.link',
      formulaVersion: 1,
      id: 'files.link:~/entry',
      inputs: { path: '~/entry', replaces: sha256('original'), target: '~/target' },
    };
    await completeRun(trip, [link]);
    expect(keptThings(agent)).toEqual([link.id]);
    expect((await scheduledCheckIn(agent)).things).toEqual([]);
    const path = join(agent.home, 'entry');
    unlinkSync(path);
    symlinkSync('~/target', path);
    expect((await scheduledCheckIn(agent)).things).toMatchObject([
      { outcome: 'drifted', thing: link.id },
    ]);
    await completeRun(trip, [
      {
        ...write,
        inputs: {
          content: 'restored',
          path: '~/entry',
          replaces: { targetHash: sha256('~/target') },
        },
      },
    ]);
    expect(keptThings(agent)).toEqual([write.id]);
    await completeRun(trip, [
      { ...write, inputs: { path: '~/entry', replaces: sha256('restored'), state: 'absent' } },
    ]);
    expect(keptThings(agent)).toEqual([]);
    expect((await scheduledCheckIn(agent)).things).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 60_000);
