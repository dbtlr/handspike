import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { redacted } from '../capture/redact.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { cut, keep, recheck } from './drift.js';
import type { KeptThing } from './drift.js';
import type { Drift, Formula } from './formula.js';

type Inputs = { key: string; value: string };
const inputs = z.strictObject({ key: z.string(), value: z.string() });

/** A formula over an in-memory machine, as run.test.ts has one, with a drift part to override. */
function machine(state: Record<string, string> = {}) {
  const probed: string[] = [];
  const formula = (overrides: Partial<Formula<Inputs, string | null>> = {}): Formula => ({
    name: 't.set',
    version: 1,
    privilege: 'user',
    inputs,
    subject: (i: Inputs) => i.key,
    describe: (i: Inputs) => `set ${i.key}`,
    async probe(_ctx: unknown, i: Inputs) {
      probed.push(i.key);
      return { known: true, found: state[i.key] ?? null };
    },
    check: (i: Inputs, found: string | null) => found === i.value,
    async apply() {
      return { ok: true, detail: '' };
    },
    ...overrides,
  });
  return { state, probed, formula };
}

const drift = (
  overrides: Partial<Drift<Inputs, string | null, { key: string; hash: string }>> = {},
): Drift<Inputs, string | null, { key: string; hash: string }> => ({
  recorded: z.strictObject({ key: z.string(), hash: z.string() }),
  record: (i) => ({ key: i.key, hash: `#${i.value}` }),
  probe: async (_ctx, r) => ({ known: true, found: r.key }),
  holds: () => true,
  ...overrides,
});

const executor = () => scriptedExecutor(makeScratchDirectory('drift'));
const options = { detailLength: 512 };

test('a formula that keeps nothing leaves what was kept for its thing as it was', () => {
  const { formula } = machine();
  expect(keep(formula({ drift: 'none' }), { key: 'a', value: 'v' }, 'v', '/home/user')).toEqual({
    kind: 'none',
  });
});

test('a formula that states no drift keeps its inputs as they are', () => {
  const { formula } = machine();
  expect(keep(formula(), { key: 'a', value: 'v' }, 'v', '/home/user')).toEqual({
    kind: 'record',
    formula: 't.set',
    formulaVersion: 1,
    recorded: { key: 'a', value: 'v' },
  });
});

test("inputs kept as they are that the formula's own redact would change are refused, never kept", () => {
  // Capture's redaction by key misses the value of `github.token`; this formula's own redact does not.
  const { formula } = machine();
  const ownRedact = formula({
    redact: (given) => ({ ...given, value: redacted(given.value) }),
  });
  const kept = keep(
    ownRedact,
    { key: 'github.token', value: 'example-secret-value' },
    null,
    '/home/user',
  );
  expect(kept).toMatchObject({ kind: 'refused', formula: 't.set', formulaVersion: 1 });
  expect(JSON.stringify(kept)).not.toContain('example-secret-value');
});

test('a recorded form keeps what the drift part records', () => {
  const { formula } = machine();
  expect(keep(formula({ drift: drift() }), { key: 'a', value: 'v' }, 'v', '/home/user')).toEqual({
    kind: 'record',
    formula: 't.set',
    formulaVersion: 1,
    recorded: { key: 'a', hash: '#v' },
  });
});

test('a record of null retires the thing', () => {
  const { formula } = machine();
  const retiring = formula({ drift: drift({ record: () => null }) });
  expect(keep(retiring, { key: 'a', value: 'v' }, null, '/home/user')).toEqual({ kind: 'retire' });
});

test('a recorded form its schema rejects is refused, without the value', () => {
  const { formula } = machine();
  const bad = formula({
    drift: drift({ record: (i) => ({ key: i.key, hash: 'h', stray: i.value }) as never }),
  });
  const kept = keep(bad, { key: 'a', value: 'example-stray-value' }, null, '/home/user');
  expect(kept).toMatchObject({ kind: 'refused', formula: 't.set', formulaVersion: 1 });
  expect(JSON.stringify(kept)).not.toContain('example-stray-value');
});

test("a recorded form capture's redaction would change is refused, without the value", () => {
  const { formula } = machine();
  const token = `ghp_${'a'.repeat(36)}`;
  const leaky = formula({ drift: drift({ record: (i) => ({ key: i.key, hash: i.value }) }) });
  const kept = keep(leaky, { key: 'a', value: token }, null, '/home/user');
  expect(kept).toMatchObject({ kind: 'refused' });
  expect(JSON.stringify(kept)).not.toContain(token);
});

test('a recorded form that holds a secret only as its fingerprint is kept', () => {
  const { formula } = machine();
  const fingerprinted = formula({
    drift: {
      recorded: z.strictObject({ key: z.string(), apiToken: z.string() }),
      record: (i: Inputs) => ({ key: i.key, apiToken: redacted(i.value) }),
      probe: async () => ({ known: true, found: null }),
      holds: () => true,
    },
  });
  expect(
    keep(fingerprinted, { key: 'a', value: 'example-secret-value' }, null, '/home/user'),
  ).toEqual({
    kind: 'record',
    formula: 't.set',
    formulaVersion: 1,
    recorded: { key: 'a', apiToken: redacted('example-secret-value') },
  });
});

test('a recorded form that does not come back unchanged from JSON is refused', () => {
  const { formula } = machine();
  const loose = formula({
    drift: {
      ...drift(),
      recorded: z.object({ key: z.string(), at: z.date() }) as never,
      record: (i) => ({ key: i.key, at: new Date(0) }) as never,
    },
  });
  expect(keep(loose, { key: 'a', value: 'v' }, null, '/home/user')).toMatchObject({
    kind: 'refused',
  });
});

test('a record that throws is refused, never thrown, and its message is not kept', () => {
  const { formula } = machine();
  const throwing = formula({
    drift: drift({
      record: (i) => {
        throw new Error(`could not read ${i.value}`);
      },
    }),
  });
  const kept = keep(throwing, { key: 'a', value: 'example-secret-value' }, null, '/home/user');
  expect(kept).toMatchObject({ kind: 'refused' });
  expect(JSON.stringify(kept)).not.toContain('example-secret-value');
});

const thing = (overrides: Partial<KeptThing> = {}): KeptThing => ({
  thing: 't.set:a',
  formula: 't.set',
  formulaVersion: 1,
  recorded: { key: 'a', value: 'v' },
  ...overrides,
});

test('a thing whose recorded form still holds is `holds`; one whose check fails is `drifted`, with what was found', async () => {
  const { formula } = machine({ a: 'v', b: 'changed' });
  const results = await recheck(
    new Map([['t.set', formula()]]),
    executor(),
    [thing(), thing({ thing: 't.set:b', recorded: { key: 'b', value: 'v' } })],
    options,
  );
  expect(results).toEqual([
    { thing: 't.set:a', outcome: 'holds', detail: '' },
    { thing: 't.set:b', outcome: 'drifted', detail: 'found "changed"' },
  ]);
});

test('a formula with a drift part is re-checked with its own probe and holds', async () => {
  const { formula, probed } = machine();
  const own = formula({
    drift: drift({
      probe: async (_ctx, r) => ({ known: true, found: `${r.hash}!` }),
      holds: (r, found) => found === r.hash,
    }),
  });
  const [result] = await recheck(
    new Map([['t.set', own]]),
    executor(),
    [thing({ recorded: { key: 'a', hash: '#v' } })],
    options,
  );
  expect(result).toEqual({ thing: 't.set:a', outcome: 'drifted', detail: 'found "#v!"' });
  expect(probed).toEqual([]);
});

test('a probe that finds an unknown shape is `unrecognized`, with its reason', async () => {
  const { formula } = machine();
  const unknown = formula({
    probe: async () => ({ known: false, reason: 'a folder is there', findings: { type: 'x' } }),
  });
  const [result] = await recheck(new Map([['t.set', unknown]]), executor(), [thing()], options);
  expect(result?.outcome).toBe('unrecognized');
  expect(result?.detail).toContain('a folder is there');
});

test('a marker is `unchecked`, with the reason it records, and nothing is probed', async () => {
  const { formula, probed } = machine();
  const [result] = await recheck(
    new Map([['t.set', formula()]]),
    executor(),
    [thing({ recorded: null, unchecked: 'its recorded form was refused' })],
    options,
  );
  expect(result).toEqual({
    thing: 't.set:a',
    outcome: 'unchecked',
    detail: 'its recorded form was refused',
  });
  expect(probed).toEqual([]);
});

test('a formula the Agent no longer holds is `unchecked`, naming the version', async () => {
  const [result] = await recheck(new Map(), executor(), [thing()], options);
  expect(result?.outcome).toBe('unchecked');
  expect(result?.detail).toContain('t.set');
  expect(result?.detail).toContain('version 1');
});

test('a formula held at another version is `unchecked`, naming both versions', async () => {
  const { formula, probed } = machine();
  const [result] = await recheck(
    new Map([['t.set', { ...formula(), version: 2 }]]),
    executor(),
    [thing()],
    options,
  );
  expect(result?.outcome).toBe('unchecked');
  expect(result?.detail).toContain('version 2');
  expect(result?.detail).toContain('version 1');
  expect(probed).toEqual([]);
});

test('a recorded form its schema rejects is `unchecked`', async () => {
  const { formula, probed } = machine();
  const [result] = await recheck(
    new Map([['t.set', formula()]]),
    executor(),
    [thing({ recorded: { key: 'a' } })],
    options,
  );
  expect(result?.outcome).toBe('unchecked');
  expect(probed).toEqual([]);
});

test('a probe that throws is `unchecked`, with its message redacted', async () => {
  const token = `ghp_${'b'.repeat(36)}`;
  const { formula } = machine();
  const throwing = formula({
    probe: async () => {
      throw new Error(`git printed ${token}`);
    },
  });
  const [result] = await recheck(new Map([['t.set', throwing]]), executor(), [thing()], options);
  expect(result?.outcome).toBe('unchecked');
  expect(result?.detail).toBe(`git printed ${redacted(token)}`);
});

test('a probe that asks to back up is `unchecked`: re-checking backs nothing up', async () => {
  const { formula } = machine();
  const backingUp = formula({
    probe: async (ctx) => {
      await ctx.backup('~/.zshrc');
      return { known: true, found: 'v' };
    },
  });
  const [result] = await recheck(new Map([['t.set', backingUp]]), executor(), [thing()], options);
  expect(result).toEqual({
    thing: 't.set:a',
    outcome: 'unchecked',
    detail: 're-checking backs nothing up',
  });
});

test('one memo is shared by every probe of the pass', async () => {
  let reads = 0;
  const { formula } = machine({ a: 'v', b: 'v' });
  const memoized = formula({
    probe: async (ctx, i) => {
      await ctx.memo('t:read', async () => ++reads);
      return { known: true, found: i.value };
    },
  });
  await recheck(
    new Map([['t.set', memoized]]),
    executor(),
    [thing(), thing({ thing: 't.set:b', recorded: { key: 'b', value: 'v' } })],
    options,
  );
  expect(reads).toBe(1);
});

test('what was found is redacted as structure and as text', async () => {
  const token = `ghp_${'c'.repeat(36)}`;
  const { formula } = machine();
  const leaky = formula({
    probe: async () => ({
      known: true,
      found: { password: 'example-secret-value', note: token } as never,
    }),
  });
  const [result] = await recheck(new Map([['t.set', leaky]]), executor(), [thing()], options);
  expect(result?.outcome).toBe('drifted');
  expect(result?.detail).not.toContain('example-secret-value');
  expect(result?.detail).not.toContain(token);
  expect(result?.detail).toContain(redacted('example-secret-value'));
});

test('a detail longer than the bound is cut to it, saying how much was cut', async () => {
  const { formula } = machine({ a: 'x'.repeat(200) });
  const [result] = await recheck(new Map([['t.set', formula()]]), executor(), [thing()], {
    detailLength: 64,
  });
  expect(result?.detail.length).toBeLessThanOrEqual(64);
  expect(result?.detail).toMatch(/… \(\d+ more characters\)$/);
  const cutCount = Number(/\((\d+) more/.exec(result!.detail)![1]);
  expect(result!.detail.length - /… \(.*$/.exec(result!.detail)![0].length + cutCount).toBe(
    'found "'.length + 200 + 1,
  );
});

test('cutting never leaves half of a character that takes two', () => {
  const text = `${'a'.repeat(9)}${'😀'.repeat(40)}`;
  for (let length = 30; length < 40; length++) {
    const out = cut(text, length);
    expect(out.length).toBeLessThanOrEqual(length);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  }
});
