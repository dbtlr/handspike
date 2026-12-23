import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import {
  intervalSeconds,
  node,
  startRoundTrip,
  stopRoundTrip,
  until,
} from './round-trip-fixture.js';
import type { RoundTripOptions } from './round-trip-fixture.js';

// Which files and links the Agent checks for drift, between the real Hub and the real Agent:
// every declared one, whether an apply wrote it or found it matching, and none that was withdrawn.

const host = { 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n' };

async function fixture(
  files: Readonly<Record<string, string>>,
  options: Pick<RoundTripOptions, 'formulas'> = {},
) {
  const fleet = writeCheckout({ ...host, ...files });
  const scratch = makeScratchDirectory('agent-files');
  const trip = await startRoundTrip(scratch, { drift: true, fleet, ...options });
  onTestFinished(async () => stopRoundTrip(trip));
  const idle = async () => {
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
  };
  const plan = async () => {
    const answer = await trip.hub.cli().plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer));
    }
    return answer.plan;
  };
  const behind = () => behindStore(trip.hub.database).get(node);
  const push = async () => {
    // oxlint-disable-next-line eslint/prefer-spread -- the request of the CLI, not a function call.
    const answer = await trip.hub.cli().apply();
    await idle();
    return answer;
  };
  return {
    // Until the Hub has settled an apply, it refuses the next one.
    apply: async () => {
      expect(await push()).toMatchObject({ outcome: 'pushed' });
      await until(() => behind() === undefined, 'the Hub settles the apply');
    },
    behind,
    checkIn: async () => {
      trip.agent.timers.fire('check-in');
      await idle();
    },
    drift: async () => (await trip.hub.cli().state()).drift?.things.map(({ thing }) => thing),
    fleet,
    home: (name: string) => join(trip.agent.home, name),
    kept: () => trip.agent.kept?.all().map(({ thing }) => thing),
    plan,
    push,
    scratch,
    trip,
  };
}

test('an apply over files and links that already match starts their checks and changes nothing', async () => {
  const trip = await fixture({
    'layers/base/files.yaml': '"~/.vimrc": {link: "~/vim/vimrc"}\n',
    'layers/base/files/.profile': 'mine\n',
  });
  const { apply, checkIn, drift, home, plan } = trip;
  writeFileSync(home('.profile'), 'mine\n');
  symlinkSync(home('vim/vimrc'), home('.vimrc'));
  const before = lstatSync(home('.profile'));
  await checkIn();

  expect(describePlan(await plan())).toEqual([
    'node-a matches its configuration. An apply only starts checking 2 item(s) for drift, and changes none of them.',
    '  monitor files ~/.profile: already matches; start checking it for drift',
    '  monitor files ~/.vimrc: already matches; start checking it for drift',
    'Operations to send (2):',
    '  start checking ~/.profile for drift',
    '  start checking ~/.vimrc for drift',
  ]);
  await apply();
  expect(lstatSync(home('.profile'))).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  await checkIn();
  expect((await plan()).changes).toEqual([]);
  expect(await drift()).toEqual([]);

  writeFileSync(home('.profile'), 'edited by another program\n');
  unlinkSync(home('.vimrc'));
  await checkIn();
  expect(await drift()).toEqual(['files.file:~/.profile', 'files.link:~/.vimrc']);
}, 40_000);

test('a file is checked again after an apply when the Agent lost what it kept', async () => {
  const trip = await fixture({ 'layers/base/files/.profile': 'managed\n' });
  const { apply, checkIn, drift, home, plan, scratch } = trip;
  await checkIn();
  await apply();
  await trip.trip.stopAgent();
  writeFileSync(join(scratch, 'agent/kept/kept.db'), 'damaged');
  for (const suffix of ['-wal', '-shm']) {
    rmSync(join(scratch, `agent/kept/kept.db${suffix}`), { force: true });
  }
  await trip.trip.restartAgent();
  await checkIn();

  expect((await plan()).changes.map(({ action }) => action)).toEqual(['monitor']);
  await apply();
  expect((await plan()).changes).toEqual([]);
  writeFileSync(home('.profile'), 'edited by hand\n');
  await checkIn();
  expect(await drift()).toEqual(['files.file:~/.profile']);
}, 40_000);

test('a withdrawn file or link stays on the Node and leaves the drift report', async () => {
  const trip = await fixture({
    'layers/base/files.yaml': '"~/.vimrc": {link: "~/vim/vimrc"}\n',
    'layers/base/files/.profile': 'managed\n',
  });
  const { apply, checkIn, drift, fleet, home, kept, plan } = trip;
  await checkIn();
  await apply();
  writeFileSync(home('.profile'), 'edited by hand\n');
  await checkIn();
  expect(await drift()).toEqual(['files.file:~/.profile']);

  writeFileSync(join(fleet, 'layers/base/files.yaml'), '{}\n');
  rmSync(join(fleet, 'layers/base/files/.profile'));
  expect((await plan()).changes.map(({ action, detail, item }) => [action, item, detail])).toEqual([
    ['remove', '~/.profile', 'stop checking it for drift, and leave what is there'],
    ['remove', '~/.vimrc', 'stop checking it for drift, and leave what is there'],
  ]);
  await apply();
  await checkIn();
  expect(await drift()).toEqual([]);
  expect(kept()).toEqual([]);
  expect((await plan()).changes).toEqual([]);
  expect(readFileSync(home('.profile'), 'utf8')).toBe('edited by hand\n');
  expect(lstatSync(home('.vimrc')).isSymbolicLink()).toBe(true);
}, 40_000);

test('a file declared absent that someone already removed leaves the drift report', async () => {
  const trip = await fixture({ 'layers/base/files/.profile': 'managed\n' });
  const { apply, checkIn, drift, fleet, home, plan } = trip;
  await checkIn();
  await apply();
  unlinkSync(home('.profile'));
  rmSync(join(fleet, 'layers/base/files/.profile'));
  writeFileSync(join(fleet, 'layers/base/files.yaml'), '"~/.profile": {state: absent}\n');
  await checkIn();
  expect(await drift()).toEqual(['files.file:~/.profile']);
  expect(await plan()).toMatchObject({
    changes: [{ action: 'remove', detail: 'already absent; stop checking it for drift' }],
    run: [{ description: 'stop checking ~/.profile for drift' }],
  });
  await apply();
  await checkIn();
  expect(await drift()).toEqual([]);
  expect((await plan()).changes).toEqual([]);
}, 40_000);

test('an Agent without the retirement is sent none, and its withdrawn file holds nothing up', async () => {
  const formulas = new Map([...builtInFormulas].filter(([name]) => name !== 'files.retire'));
  const trip = await fixture({ 'layers/base/files/.profile': 'managed\n' }, { formulas });
  const { apply, checkIn, fleet, plan } = trip;
  await checkIn();
  await apply();
  rmSync(join(fleet, 'layers/base/files/.profile'));
  await checkIn();
  expect(await plan()).toMatchObject({ changes: [], held: [], run: [] });
}, 40_000);

// Reports past the wait that follows a run, so that catch-up would push if the Node were behind.
async function reportLater({ checkIn, trip }: Awaited<ReturnType<typeof fixture>>) {
  for (const _ of [1, 2]) {
    trip.hub.advanceClock(intervalSeconds * 1000);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one report after the other.
    await checkIn();
  }
  await trip.stopFinisher();
}

const backups = (scratch: string) =>
  readdirSync(scratch, { encoding: 'utf8', recursive: true }).filter(
    (path) => path.startsWith('backups-') && path.endsWith('.profile'),
  );

test('an apply that only starts checks leaves a file edited after its plan to the next plan', async () => {
  const trip = await fixture({ 'layers/base/files/.profile': 'mine\n' });
  const { behind, checkIn, home, plan, push, scratch } = trip;
  writeFileSync(home('.profile'), 'mine\n');
  await checkIn();
  writeFileSync(home('.profile'), 'saved since\n');
  expect(await push()).toMatchObject({ behind: null, outcome: 'pushed' });
  expect(behind()).toBeUndefined();

  await reportLater(trip);
  expect(readFileSync(home('.profile'), 'utf8')).toBe('saved since\n');
  expect(backups(scratch)).toEqual([]);
  expect((await plan()).changes).toMatchObject([{ action: 'update', item: '~/.profile' }]);
}, 40_000);

test('a Node that was away while an apply only started checks is not behind, and keeps a later edit', async () => {
  const trip = await fixture({ 'layers/base/files/.profile': 'mine\n' });
  const { behind, checkIn, home, plan, push, scratch } = trip;
  writeFileSync(home('.profile'), 'mine\n');
  await checkIn();
  await trip.trip.stopAgent();
  expect(await push()).toMatchObject({ behind: null, outcome: 'not-pushed' });
  expect(behind()).toBeUndefined();

  writeFileSync(home('.profile'), 'a week of edits\n');
  await trip.trip.restartAgent();
  await reportLater(trip);
  expect(readFileSync(home('.profile'), 'utf8')).toBe('a week of edits\n');
  expect(backups(scratch)).toEqual([]);
  expect((await plan()).changes).toMatchObject([{ action: 'update', item: '~/.profile' }]);
}, 40_000);

test.each([
  ['only starts checks', {}],
  ['also writes a file', { 'layers/base/files/.new': 'new\n' }],
])(
  'an apply that %s owes the Node nothing for a file that a stage comes to hold',
  async (_, more) => {
    const trip = await fixture({
      'fleet/procedures/update.yaml':
        'stages: [{name: clients, on: {node: node-a}, rollout: [{use: tool}]}]\n',
      'layers/base/recipes.yaml':
        'recipes: {tool: {files: {"~/tool": {content: v1}}}}\nuse: {tool: {recipe: tool}}\n',
      ...more,
    });
    const { behind, checkIn, home, plan, push } = trip;
    writeFileSync(home('tool'), 'v1');
    await checkIn();
    writeFileSync(home('tool'), 'edited');
    expect(await push()).toMatchObject({ outcome: 'pushed' });
    await checkIn();
    await until(() => behind() === undefined, 'the Hub settles the apply');
    expect(await plan()).toMatchObject({ held: [{ id: 'files.file:~/tool' }], run: [] });
    expect(readFileSync(home('tool'), 'utf8')).toBe('edited');
  },
  40_000,
);

test('more matching files than one run carries hold no other work back, and the next plan offers the rest', async () => {
  const names = Array.from({ length: 520 }, (_, index) => `.d/${String(index).padStart(3, '0')}`);
  const trip = await fixture({
    ...Object.fromEntries(names.map((name) => [`layers/base/files/${name}`, 'same\n'])),
    'layers/base/files/.new': 'new\n',
  });
  const { behind, checkIn, home, plan, push } = trip;
  mkdirSync(home('.d'));
  for (const name of names) {
    writeFileSync(home(name), 'same\n');
  }
  await checkIn();
  const lines = describePlan(await plan());
  expect(lines[0]).toBe(
    'node-a: 1 change(s) to apply. It also starts checking 511 item(s) for drift.',
  );
  expect(lines).toContain(
    '  update files checks: 9 more item(s) already match; one run carries at most 512 operations, so plan again after this apply to start checking them',
  );
  expect(await push()).toMatchObject({ outcome: 'pushed' });
  await checkIn();
  expect(readFileSync(home('.new'), 'utf8')).toBe('new\n');
  await until(() => behind() === undefined, 'the Hub settles the apply');
  expect((await plan()).changes.map(({ action, item }) => [action, item])).toEqual(
    names.slice(-9).map((name) => ['monitor', `~/${name}`]),
  );
}, 120_000);
