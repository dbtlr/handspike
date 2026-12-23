import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { sha256 } from '@handspike/engine/capture/files.js';
import { names } from '@handspike/engine/executor/exchange.js';
import { applyPlan } from '@handspike/hub/src/apply/apply.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { planNode } from '@handspike/hub/src/apply/plan.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test, vi } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

async function settingsFleet(keys: string) {
  const scratch = makeScratchDirectory('agent-keys');
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [editor]',
    'layers/base/keys.yaml': keys,
    'layers/base/variables.yaml': 'theme: blue',
    'layers/tag-editor/keys.yaml': '{}',
  });
  const trip = await startRoundTrip(scratch, { drift: true, fleet: checkout });
  const { hub } = trip;
  const context = { checkout, ...hub };
  const plan = async () => {
    const result = await planNode(context, node, 'operator');
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result.refusal));
    }
    return result.plan;
  };
  const check = async () => {
    trip.agent.timers.fire('check-in');
    await trip.agent.loop.idle();
  };
  const apply = async () => {
    const result = await applyPlan(context, await plan());
    expect(result.kind).toBe('pushed');
    await until(
      () => behindStore(hub.database).get(node) === undefined,
      'the Hub received successful operations',
    );
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
  };
  return { apply, check, checkout, file: join(trip.agent.home, 'settings'), plan, scratch, trip };
}

test('the Hub plans scoped keys, reports a changed default without drift and withdraws additions after restart', async () => {
  const { scratch, checkout, trip, plan, apply, check, file } = await settingsFleet(`
theme: {path: ~/settings, format: json, key: [theme], hold: enforce, value: "\${theme}"}
size: {path: ~/settings, format: json, key: [size], hold: default, value: 4}
plugins: {path: ~/settings, format: json, key: [plugins], hold: contain, value: [format]}
`);
  const original = '{"theme":"old","private":"outside-value","plugins":["local"]}';
  try {
    writeFileSync(join(checkout, 'layers/tag-editor/keys.yaml'), 'plugins: {value: [lint]}');
    writeFileSync(file, original);
    await check();
    expect((await plan()).run).toHaveLength(3);
    await apply();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      plugins: ['local', 'format', 'lint'],
      private: 'outside-value',
      size: 4,
      theme: 'blue',
    });
    const backup = readdirSync(scratch).find((name) => name.startsWith('backups-'))!;
    expect(readFileSync(join(scratch, backup, 'home/settings'), 'utf8')).toBe(original);
    expect((await plan()).changes).toEqual([]);
    expect(JSON.stringify(trip.agent.sent)).not.toContain('outside-value');
    expect(JSON.stringify(trip.agent.sent)).not.toContain('local"');
    await trip.stopAgent();
    await trip.restartAgent();
    expect((await plan()).run).toEqual([]);
    writeFileSync(file, '{"theme":"manual","size":8,"plugins":["local","format","lint","other"]}');
    await check();
    const next = await plan();
    expect(next.run.map((op) => op.operation.id)).toEqual([
      'settings.key:["~/settings",["theme"]]',
    ]);
    expect(next.changes.some((row) => row.detail.includes('default'))).toBe(true);
    expect((await trip.hub.cli().state()).drift?.things.map((t) => t.thing)).toEqual([
      'settings.key:["~/settings",["theme"]]',
    ]);
    writeFileSync(join(checkout, 'layers/base/keys.yaml'), '{}');
    writeFileSync(join(checkout, 'layers/tag-editor/keys.yaml'), '{}');
    await check();
    await apply();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      plugins: ['local', 'other'],
      size: 8,
      theme: 'manual',
    });
    expect(trip.agent.kept?.all()).toEqual([]);
    await check();
    expect((await plan()).changes).toEqual([]);
    expect((await trip.hub.cli().state()).drift?.things).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);

test('a refused same-value save leaves prior monitoring intact and a fresh plan restores coverage without claiming the save', async () => {
  const initial = 'old: {path: ~/settings, format: json, key: [old], hold: enforce, value: 1}';
  const { trip, checkout, plan, apply, file, check } = await settingsFleet(initial);
  const source = join(checkout, 'layers/base/keys.yaml');
  try {
    await apply();
    const prior = trip.agent.kept!.all();
    expect(prior).toHaveLength(1);
    writeFileSync(
      source,
      `${initial.replace(
        'value: 1',
        'value: 2',
      )}\nnew: {path: ~/settings, format: json, key: [new], hold: enforce, value: 3}`,
    );
    await check();
    const concurrent = '{"old":2,"new":3}';
    // One save lands just before the exchange, and the next just before it is taken back.
    const saves = ['{"displaced":true}', concurrent];
    const { exchange } = names;
    const spy = vi.spyOn(names, 'exchange').mockImplementation((staged, path) => {
      const save = path === file ? saves.shift() : undefined;
      if (save !== undefined) {
        writeFileSync(file, save);
      }
      exchange(staged, path);
    });
    try {
      const run = await trip.hub.push((await plan()).run.map((item) => item.operation));
      await until(() => trip.hub.record(run).endedAt !== undefined, 'the refused run was reported');
      await trip.agent.queue.idle();
      await trip.agent.loop.idle();
      const results = trip.hub.record(run).operations;
      expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
      const path = /recovery path: ([^;]+)/u.exec(results[0]!.detail ?? '')?.[1];
      expect(readFileSync(path!, 'utf8')).toBe('{"displaced":true}');
    } finally {
      spy.mockRestore();
    }
    expect(trip.agent.kept!.all()).toEqual(prior);
    await check();
    expect((await trip.hub.cli().state()).drift?.things.map((t) => t.thing)).toEqual([
      prior[0]!.thing,
    ]);
    expect((await plan()).run).toHaveLength(2);
    await apply();
    expect(trip.agent.kept!.all()).toHaveLength(2);
    expect((await plan()).run).toEqual([]);
    writeFileSync(file, '{}');
    await check();
    expect((await trip.hub.cli().state()).drift?.things).toHaveLength(2);
    writeFileSync(file, concurrent);
    writeFileSync(source, '{}');
    await check();
    await apply();
    expect(readFileSync(file, 'utf8')).toBe(concurrent);
    expect(trip.agent.kept!.all()).toHaveLength(0);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);

test('a failed key capture refuses planning until the Agent can read the file again', async () => {
  const { trip, file, check, plan } = await settingsFleet(
    'mode: {path: ~/settings, format: json, key: [mode], hold: default, value: x}',
  );
  try {
    writeFileSync(file, '{"unrelated": malformed');
    await check();
    await expect(plan()).rejects.toThrow(/capture-failed.*keys/);
    expect(JSON.stringify(trip.agent.sent)).not.toContain('unrelated');
    writeFileSync(file, '{}');
    await check();
    expect((await plan()).run).toHaveLength(1);
  } finally {
    await stopRoundTrip(trip);
  }
});

test('a declaration that takes over the whole file retires prior keys without editing its new content', async () => {
  const { trip, checkout, file, check, apply, plan } = await settingsFleet(
    'mode: {path: ~/settings, format: json, key: [mode], hold: enforce, value: blue}',
  );
  try {
    await apply();
    writeFileSync(join(checkout, 'layers/base/keys.yaml'), '{}');
    await fs.mkdir(join(checkout, 'layers/base/files'));
    const whole = '{"mode":"blue","also":true}\n';
    writeFileSync(join(checkout, 'layers/base/files/settings'), whole);
    await check();
    await apply();
    expect(readFileSync(file, 'utf8')).toBe(whole);
    expect((await plan()).changes).toEqual([]);
    expect(trip.agent.kept?.all().map((row) => row.thing)).toEqual(['files.file:~/settings']);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);

test('losing the Agent store reestablishes monitoring without restoring permission to delete', async () => {
  const { trip, checkout, file, check, apply, plan, scratch } = await settingsFleet(
    'mode: {path: ~/settings, format: yaml, key: [mode], hold: enforce, value: blue}',
  );
  try {
    await apply();
    const written = readFileSync(file, 'utf8');
    await trip.stopAgent();
    await fs.rename(join(scratch, 'agent/kept'), join(scratch, 'old-kept'));
    await trip.restartAgent();
    expect(trip.agent.kept?.all()).toEqual([]);
    expect((await plan()).run).toHaveLength(1);
    await apply();
    expect((await plan()).run).toEqual([]);
    writeFileSync(join(checkout, 'layers/base/keys.yaml'), '{}');
    await check();
    await apply();
    expect(readFileSync(file, 'utf8')).toBe(written);
    expect(trip.agent.kept?.all()).toEqual([]);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);

/** Leaves the file as a SIGKILL between its displacement and the new file's publication does. */
function cutReplacement(file: string) {
  const staging = mkdtempSync(
    join(dirname(file), `.handspike-${sha256(basename(file)).slice(0, 16)}-`),
  );
  renameSync(file, join(staging, 'original'));
}
const enforceTheme =
  'theme: {path: ~/settings, format: json, key: [theme], hold: enforce, value: dark}';

test('an Agent that starts after a cut replacement puts the file back before it reports', async () => {
  const { trip, plan, apply, check, file } = await settingsFleet(enforceTheme);
  try {
    writeFileSync(file, '{"theme":"light","mine":[1,2,3]}', { mode: 0o600 });
    await check();
    await trip.stopAgent();
    cutReplacement(file);
    await trip.restartAgent();
    expect(readFileSync(file, 'utf8')).toBe('{"theme":"light","mine":[1,2,3]}');
    expect((await plan()).run).toHaveLength(1);
    await apply();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mine: [1, 2, 3], theme: 'dark' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);

test('a plan made while the original was aside writes nothing, and catch-up then keeps every key', async () => {
  const { trip, plan, check, checkout, file } = await settingsFleet(enforceTheme);
  const { hub } = trip;
  try {
    writeFileSync(file, '{"theme":"light","mine":[1,2,3]}', { mode: 0o600 });
    cutReplacement(file);
    // The Hub now believes there is no file, and pushes a change that would make one.
    await check();
    expect((await applyPlan({ checkout, ...hub }, await plan())).kind).toBe('pushed');
    await until(() => existsSync(file), 'the refused creation put the original back');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    expect(readFileSync(file, 'utf8')).toBe('{"theme":"light","mine":[1,2,3]}');
    // No operator from here on.
    hub.advanceClock(3_600_000);
    await check();
    // A replacement leaves the path empty for a moment, so a read can find nothing there.
    const theme = (): unknown => {
      try {
        return JSON.parse(readFileSync(file, 'utf8')).theme;
      } catch {
        return undefined;
      }
    };
    await until(() => theme() === 'dark', 'catch-up set the key');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mine: [1, 2, 3], theme: 'dark' });
  } finally {
    await stopRoundTrip(trip);
  }
}, 30000);
