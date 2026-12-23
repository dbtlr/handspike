import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { redacted } from '../capture/redact.js';
import { OutcomeUnknownError } from '../executor/bounded.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Kept } from './drift.js';
import { operation } from './formula.js';
import type { Formula, Operation } from './formula.js';
import { combineOperations, describeOperation, RunEndedError, runOperations } from './run.js';
import type { RunContext } from './run.js';

type Inputs = { key: string; value: string };
const inputs = z.object({ key: z.string(), value: z.string() });

/**
 * A formula over an in-memory machine: `state` maps a key to its value. `calls` records what the
 * formula did, in order, so a test can see the order runOperations works in.
 */
function machine(state: Record<string, string> = {}) {
  const calls: string[] = [];
  const formula = (
    name: string,
    overrides: Partial<Formula<Inputs, string | null>> = {},
  ): Formula<Inputs, string | null> => ({
    name,
    version: 1,
    privilege: 'user',
    inputs,
    subject: (i) => i.key,
    describe: (i) => `set ${i.key} to ${i.value}`,
    async probe(_ctx, i) {
      calls.push(`probe ${i.key}`);
      return { known: true, found: state[i.key] ?? null };
    },
    check: (i, found) => found === i.value,
    async apply(_ctx, i) {
      calls.push(`apply ${i.key}`);
      state[i.key] = i.value;
      return { ok: true, detail: `set ${i.key}` };
    },
    ...overrides,
  });
  return { state, calls, formula };
}

function context(
  formulas: Formula<Inputs, string | null>[],
  overrides: Partial<RunContext> = {},
): RunContext & { started: string[] } {
  const home = makeScratchDirectory('run');
  const started: string[] = [];
  return {
    started,
    executor: scriptedExecutor(home),
    formulas: new Map(formulas.map((f) => [f.name, f as Formula])),
    backupDir: join(home, 'backups'),
    secrets: [],
    starting: async (id, description) => {
      started.push(`${id}: ${description}`);
    },
    ...overrides,
  };
}

const op = (
  formula: string,
  key: string,
  value = 'v',
  requires: readonly string[] = [],
): Operation => ({
  id: `${formula}:${key}`,
  formula,
  formulaVersion: 1,
  inputs: { key, value },
  requires,
});

test('an operation built for version 2 of a formula fails on a registry holding version 1, naming both', async () => {
  const { calls, formula } = machine();
  const v2 = { ...formula('t.set'), version: 2 };
  const [result] = await runOperations(context([formula('t.set')]), [
    operation(v2, { key: 'a', value: 'v' }),
  ]);
  expect(result!.status).toBe('failed');
  expect(result!.detail).toContain('version 2');
  expect(result!.detail).toContain('version 1');
  expect(calls).toEqual([]);
});

test('an operation whose formula is not in the registry fails, naming the version it wants', async () => {
  const { formula } = machine();
  const [result] = await runOperations(context([formula('t.other')]), [op('t.set', 'a')]);
  expect(result!.status).toBe('failed');
  expect(result!.detail).toBe(
    'no formula named t.set is held here, and the operation names version 1',
  );
});

test('an operation whose inputs carry a key the formula does not know fails its inputs check', async () => {
  const { calls, formula } = machine();
  const strict = {
    ...formula('t.set'),
    inputs: z.strictObject({ key: z.string(), value: z.string() }),
  };
  const extra = { ...op('t.set', 'a'), inputs: { key: 'a', value: 'v', stray: 1 } };
  const [result] = await runOperations(context([strict]), [extra]);
  expect(result!.status).toBe('failed');
  expect(result!.detail).toContain('its inputs do not fit t.set');
  expect(calls).toEqual([]);
});

test('an operation whose check fails is applied and verified; one already true completes with nothing applied', async () => {
  const { state, calls, formula } = machine({ b: 'v' });
  const ctx = context([formula('t.set')]);
  const results = await runOperations(ctx, [op('t.set', 'a'), op('t.set', 'b')]);
  expect(results).toEqual([
    { id: 't.set:a', operation: 'set a to v', status: 'completed', detail: 'set a' },
    { id: 't.set:b', operation: 'set b to v', status: 'completed', detail: 'already holds' },
  ]);
  expect(calls).toEqual(['probe a', 'apply a', 'probe a', 'probe b']);
  expect(state).toEqual({ a: 'v', b: 'v' });
  expect(ctx.started).toEqual(['t.set:a: set a to v', 't.set:b: set b to v']);
});

test('operations that share an id all fail, naming it, and the rest run', async () => {
  const { calls, formula } = machine();
  const results = await runOperations(context([formula('t.set')]), [
    op('t.set', 'a'),
    op('t.set', 'b'),
    op('t.set', 'a', 'w'),
  ]);
  expect(results.map((r) => [r.id, r.status])).toEqual([
    ['t.set:a', 'failed'],
    ['t.set:b', 'completed'],
    ['t.set:a', 'failed'],
  ]);
  expect(results[0]?.detail).toContain('t.set:a');
  expect(results[0]?.detail).toContain('more than one operation');
  expect(calls).toEqual(['probe b', 'apply b', 'probe b']);
});

test('an operation that requires an id the run does not hold fails, naming it', async () => {
  const { formula } = machine();
  const [result] = await runOperations(context([formula('t.set')]), [
    op('t.set', 'a', 'v', ['t.set:nowhere']),
  ]);
  expect(result).toMatchObject({ status: 'failed' });
  expect(result?.detail).toContain('t.set:nowhere');
  expect(result?.detail).toContain('not in the run');
});

test('operations whose requirements form a cycle fail, naming the cycle, and what needs them is skipped', async () => {
  const { calls, formula } = machine();
  const results = await runOperations(context([formula('t.set')]), [
    op('t.set', 'a', 'v', ['t.set:b']),
    op('t.set', 'b', 'v', ['t.set:a']),
    op('t.set', 'c', 'v', ['t.set:a']),
    op('t.set', 'self', 'v', ['t.set:self']),
    op('t.set', 'free'),
  ]);
  expect(results.map((r) => r.status)).toEqual([
    'failed',
    'failed',
    'skipped',
    'failed',
    'completed',
  ]);
  expect(results[0]?.detail).toContain('t.set:a → t.set:b → t.set:a');
  expect(results[1]?.detail).toContain('t.set:b → t.set:a → t.set:b');
  expect(results[2]?.detail).toContain('t.set:a');
  expect(results[3]?.detail).toContain('t.set:self → t.set:self');
  expect(calls).toEqual(['probe free', 'apply free', 'probe free']);
});

test('an operation starts once what it requires has completed; among the ready, the one given first goes first', async () => {
  const { calls, formula } = machine();
  const results = await runOperations(context([formula('t.set')]), [
    op('t.set', 'late', 'v', ['t.set:base']),
    op('t.set', 'other'),
    op('t.set', 'base'),
  ]);
  expect(results.map((r) => [r.id, r.status])).toEqual([
    ['t.set:late', 'completed'],
    ['t.set:other', 'completed'],
    ['t.set:base', 'completed'],
  ]);
  expect(calls.filter((c) => c.startsWith('apply'))).toEqual([
    'apply other',
    'apply base',
    'apply late',
  ]);
});

test('a failure skips what depends on it, directly or not, naming the operation, and the rest carry on', async () => {
  const { state, calls, formula } = machine();
  const ctx = context([
    formula('t.set', {
      async apply(_ctx, i) {
        calls.push(`apply ${i.key}`);
        if (i.key === 'bad') {
          return { ok: false, detail: 'exit 1' };
        }
        state[i.key] = i.value;
        return { ok: true, detail: 'ok' };
      },
    }),
  ]);
  const results = await runOperations(ctx, [
    op('t.set', 'bad'),
    op('t.set', 'child', 'v', ['t.set:bad']),
    op('t.set', 'grandchild', 'v', ['t.set:child']),
    op('t.set', 'free'),
  ]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', 'exit 1'],
    ['skipped', 'requires t.set:bad, which failed'],
    ['skipped', 'requires t.set:child, which was skipped because t.set:bad failed'],
    ['completed', 'ok'],
  ]);
  expect(calls).not.toContain('apply child');
});

test('an unknown formula and inputs its schema rejects each fail the operation before it starts', async () => {
  const { formula } = machine();
  const ctx = context([formula('t.set')]);
  const results = await runOperations(ctx, [
    op('t.missing', 'a'),
    {
      id: 't.set:x',
      formula: 't.set',
      formulaVersion: 1,
      inputs: { key: 'x', value: 3 },
      requires: [],
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
  expect(results[0]?.detail).toContain('t.missing');
  expect(results[1]?.detail).toContain('inputs');
  expect(ctx.started).toEqual([]);
});

test('an id that is not its formula and subject fails, and a credential in it is redacted', async () => {
  const { formula } = machine();
  const ctx = context([formula('t.set')]);
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const results = await runOperations(ctx, [
    {
      id: `t.set:${token}`,
      formula: 't.set',
      formulaVersion: 1,
      inputs: { key: 'x', value: 'v' },
      requires: [],
    },
    op('t.set', 'free'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
  expect(JSON.stringify(results)).not.toContain(token);
});

test('an inputs schema that throws fails only its operation, and independent ones carry on', async () => {
  const { formula } = machine();
  const throwing = z.object({ key: z.string(), value: z.string() }).refine(() => {
    throw new Error('the validator broke');
  });
  const ctx = context([formula('t.set'), { ...formula('t.bad'), inputs: throwing }]);
  const results = await runOperations(ctx, [
    {
      id: 't.bad:x',
      formula: 't.bad',
      formulaVersion: 1,
      inputs: { key: 'x', value: 'v' },
      requires: [],
    },
    op('t.set', 'free'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
  expect(results[0]?.detail).toContain('the validator broke');
});

test('a probe that finds an unknown shape fails with its findings, and nothing is applied', async () => {
  const { calls, formula } = machine();
  const ctx = context([
    formula('t.set', {
      probe: async () => ({ known: false, reason: 'a folder is there', findings: { type: 'dir' } }),
    }),
  ]);
  const [result] = await runOperations(ctx, [op('t.set', 'a')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('a folder is there');
  expect(result?.detail).toContain('"type":"dir"');
  expect(calls).toEqual([]);
});

test('a verify that finds an unknown shape, or a check that still fails, fails the operation', async () => {
  const { formula } = machine();
  let probes = 0;
  const ctx = context([
    formula('t.odd', {
      probe: async () =>
        probes++ === 0
          ? { known: true, found: null }
          : { known: false, reason: 'gone strange', findings: null },
    }),
    formula('t.stuck', { apply: async () => ({ ok: true, detail: 'ran' }) }),
  ]);
  const results = await runOperations(ctx, [op('t.odd', 'a'), op('t.stuck', 'b')]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
  expect(results[0]?.detail).toContain('gone strange');
  expect(results[1]?.detail).toContain('still fails');
  expect(results[1]?.detail).toContain('ran');
});

test('a formula that throws, in any part, fails only that operation', async () => {
  const { formula } = machine();
  const boom = (part: string) => () => {
    throw new Error(`${part} broke`);
  };
  const ctx = context([
    formula('t.probe', { probe: async () => boom('probe')() }),
    formula('t.check', { check: boom('check') }),
    formula('t.apply', { apply: async () => boom('apply')() }),
    formula('t.describe', { describe: boom('describe') }),
    formula('t.fine'),
  ]);
  const results = await runOperations(ctx, [
    op('t.probe', 'a'),
    op('t.check', 'a'),
    op('t.apply', 'a'),
    op('t.describe', 'a'),
    op('t.fine', 'a'),
  ]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', expect.stringContaining('probe broke')],
    ['failed', expect.stringContaining('check broke')],
    ['failed', expect.stringContaining('apply broke')],
    ['failed', expect.stringContaining('describe broke')],
    ['completed', 'set a'],
  ]);
  expect(results[3]?.operation).toBe('t.describe:a');
});

test('a starting call that throws fails that operation, and the run carries on', async () => {
  const { calls, formula } = machine();
  const ctx = context([formula('t.set')], {
    starting: async (id) => {
      if (id === 't.set:a') {
        throw new Error('the terminal went away');
      }
    },
  });
  const results = await runOperations(ctx, [op('t.set', 'a'), op('t.set', 'b')]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', expect.stringContaining('the terminal went away')],
    ['completed', 'set b'],
  ]);
  expect(calls).toEqual(['probe b', 'apply b', 'probe b']);
});

test('applyMany takes every ready operation of its formula ahead of others, and each verify decides', async () => {
  const { state, calls, formula } = machine({ done: 'v' });
  const batches: string[][] = [];
  const many = formula('t.many', {
    async applyMany(_ctx, items) {
      batches.push(items.map((i) => i.inputs.key));
      for (const { inputs: i } of items) {
        if (i.key !== 'bad') {
          state[i.key] = i.value;
        }
      }
      return { ok: false, detail: 'one of them failed' };
    },
  });
  const ctx = context([many, formula('t.set')]);
  const results = await runOperations(ctx, [
    op('t.set', 'first'),
    op('t.many', 'a'),
    op('t.set', 'between'),
    op('t.many', 'bad'),
    op('t.many', 'done'),
    op('t.many', 'after', 'v', ['t.many:a']),
  ]);
  expect(results.map((r) => [r.id, r.status, r.detail])).toEqual([
    ['t.set:first', 'completed', 'set first'],
    ['t.many:a', 'completed', 'one of them failed'],
    ['t.set:between', 'completed', 'set between'],
    ['t.many:bad', 'failed', expect.stringContaining('one of them failed')],
    ['t.many:done', 'completed', 'already holds'],
    ['t.many:after', 'completed', 'one of them failed'],
  ]);
  // `after` became ready during the first batch, so it waited for the next pick, after `between`.
  expect(batches).toEqual([['a', 'bad'], ['after']]);
  expect(calls.filter((c) => c.startsWith('apply'))).toEqual(['apply first', 'apply between']);
});

test('an applyMany that gives details gives each item its own, by index, and the shared detail to one without', async () => {
  const { state, formula } = machine();
  const ctx = context([
    formula('t.many', {
      async applyMany(_ctx, items) {
        for (const { inputs: i } of items) {
          state[i.key] = i.value;
        }
        return { ok: true, detail: 'all', details: ['for a', 'for b'] };
      },
    }),
  ]);
  const results = await runOperations(ctx, [
    op('t.many', 'a'),
    op('t.many', 'b'),
    op('t.many', 'c'),
  ]);
  expect(results.map((r) => r.detail)).toEqual(['for a', 'for b', 'all']);
});

test('an explicit refusal fails its input position without verifying or recording a matching save', async () => {
  const { state, calls, formula } = machine({ done: 'v' });
  const many = formula('t.many', {
    async applyMany() {
      state.a = 'v';
      state.b = 'v';
      return {
        ok: false,
        detail: 'general error',
        refused: new Map([[1, 'recovery path: /kept']]),
      };
    },
  });
  const kept: Kept[] = [];
  const results = await runOperations(
    context([many], {
      ended: (_result, index, value) => {
        kept[index] = value;
      },
    }),
    [
      op('t.many', 'done'),
      op('t.many', 'a'),
      op('t.many', 'b'),
      op('t.many', 'after', 'v', ['t.many:b']),
    ],
  );
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed', 'failed', 'skipped']);
  expect(results[2]?.detail).toBe('recovery path: /kept');
  expect(kept[2]).toEqual({ kind: 'none' });
  expect(calls).toEqual(['probe done', 'probe a', 'probe b', 'probe a']);
});

test('an applyMany that throws still lets each verify decide', async () => {
  const { state, formula } = machine();
  const ctx = context([
    formula('t.many', {
      async applyMany(_ctx, items) {
        state[items[0]!.inputs.key] = 'v';
        throw new Error('the connection dropped');
      },
    }),
  ]);
  const results = await runOperations(ctx, [op('t.many', 'a'), op('t.many', 'b')]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['completed', expect.stringContaining('the connection dropped')],
    ['failed', expect.stringContaining('the connection dropped')],
  ]);
});

test('memos are shared between probes and forgotten after every apply, even one that throws', async () => {
  const { state, formula } = machine();
  let reads = 0;
  const memoized = (
    apply: Formula<Inputs, string | null>['apply'],
  ): Partial<Formula<Inputs, string | null>> => ({
    async probe(ctx, i) {
      const all = await ctx.memo('t:all', async () => {
        reads++;
        return { ...state };
      });
      return { known: true, found: all[i.key] ?? null };
    },
    apply,
  });
  const ctx = context([
    formula(
      't.memo',
      memoized(async (_c, i) => ((state[i.key] = i.value), { ok: true, detail: '' })),
    ),
    formula(
      't.throws',
      memoized(async (_c, i) => {
        state[i.key] = i.value;
        throw new Error('half done');
      }),
    ),
  ]);
  const results = await runOperations(ctx, [
    op('t.memo', 'held', 'x'),
    op('t.throws', 'a'),
    op('t.memo', 'b'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'failed', 'completed']);
  // held's probe reads; its verify, after its apply, reads again; a's probe shares that read; b's
  // probe, after a's apply threw, reads again; b's verify, after its apply, reads again.
  expect(reads).toBe(4);
});

test('the inputs are redacted by key before describe, and what redaction removed is removed from every detail', async () => {
  const { formula } = machine();
  const secret = 'hunter2-long-value';
  const ctx = context([
    formula('t.set', {
      describe: (i) => `set ${i.key} to ${i.value}`,
      apply: async (_c, i) => ({ ok: false, detail: `git said: bad value ${i.value}` }),
    }),
  ]);
  const [result] = await runOperations(ctx, [
    {
      id: 't.set:token',
      formula: 't.set',
      formulaVersion: 1,
      inputs: { key: 'token', value: secret },
      requires: [],
    },
  ]);
  // The key named `value` is not secret-named, so structural redaction leaves it: a formula whose
  // inputs carry a secret as data supplies `redact`.
  expect(result?.operation).toBe(`set token to ${secret}`);

  const withRedact = context([
    formula('t.set', {
      redact: (i) => ({ ...i, value: redacted(i.value) }),
      apply: async (_c, i) => ({ ok: false, detail: `git said: bad value ${i.value}` }),
    }),
  ]);
  const [hidden] = await runOperations(withRedact, [
    {
      id: 't.set:token',
      formula: 't.set',
      formulaVersion: 1,
      inputs: { key: 'token', value: secret },
      requires: [],
    },
  ]);
  expect(hidden?.operation).toBe(`set token to ${redacted(secret)}`);
  expect(hidden?.detail).toBe(`git said: bad value ${redacted(secret)}`);
});

test('inputs under a secret-named key are redacted by structure when the formula has no redact', async () => {
  const secret = 'pa55word-value';
  const seen: unknown[] = [];
  const formula: Formula<{ name: string; password: string }, null> = {
    name: 't.account',
    version: 1,
    privilege: 'user',
    inputs: z.object({ name: z.string(), password: z.string() }),
    subject: (i) => i.name,
    describe: (i) => (seen.push(i), `create ${i.name} with ${i.password}`),
    probe: async () => ({ known: false, reason: 'odd', findings: { echoed: `pw=${secret}` } }),
    check: () => false,
    apply: async () => ({ ok: true, detail: '' }),
  };
  const home = makeScratchDirectory('run');
  const [result] = await runOperations(
    {
      executor: scriptedExecutor(home),
      formulas: new Map([[formula.name, formula as Formula]]),
      backupDir: join(home, 'b'),
      secrets: [],
      starting: async () => {},
    },
    [operation(formula, { name: 'ada', password: secret })],
  );
  expect(seen).toEqual([{ name: 'ada', password: redacted(secret) }]);
  expect(result?.operation).toBe(`create ada with ${redacted(secret)}`);
  expect(result?.detail).not.toContain(secret);
  expect(result?.detail).toContain(redacted(secret));
});

test('findings are redacted by key before they become text, and secrets are removed from every string', async () => {
  const delivered = 'delivered-secret-1';
  const { formula } = machine();
  const ctx = context(
    [
      formula('t.set', {
        probe: async () => ({
          known: false,
          reason: `saw ${delivered}`,
          findings: { apiKey: 'abc12345', note: `has ${delivered} inside`, short: 'ab' },
        }),
      }),
    ],
    { secrets: [delivered, 'ab'] },
  );
  const [result] = await runOperations(ctx, [op('t.set', 'a', `x ${delivered}`)]);
  expect(result?.detail).not.toContain(delivered);
  expect(result?.detail).not.toContain('abc12345');
  expect(result?.detail).toContain(redacted('abc12345'));
  expect(result?.detail).toContain(redacted(delivered));
  // A secret under four characters is not removed as text.
  expect(result?.detail).toContain('"short":"ab"');
  expect(result?.operation).toBe(`set a to x ${redacted(delivered)}`);
  expect(ctx.started).toEqual([`t.set:a: set a to x ${redacted(delivered)}`]);
});

test('descriptions and details are also redacted as text', async () => {
  const { formula } = machine();
  const token = `ghp_${'a'.repeat(30)}`;
  const ctx = context([
    formula('t.set', {
      describe: () => `export GITHUB_TOKEN=${token}`,
      apply: async () => ({ ok: false, detail: `API_KEY=plainvalue\n${token}` }),
    }),
  ]);
  const [result] = await runOperations(ctx, [op('t.set', 'a')]);
  expect(result?.operation).not.toContain(token);
  expect(ctx.started).toEqual([`t.set:a: ${result?.operation}`]);
  expect(result?.detail).not.toContain('plainvalue');
  expect(result?.detail).not.toContain(token);
});

test('an operation whose id holds a secret fails, and its id is redacted', async () => {
  const { calls, formula } = machine();
  const delivered = 'id-secret-value';
  const ctx = context([formula('t.set')], { secrets: [delivered] });
  const results = await runOperations(ctx, [op('t.set', delivered), op('t.set', 'b')]);
  expect(results[0]).toMatchObject({ id: `t.set:${redacted(delivered)}`, status: 'failed' });
  expect(JSON.stringify(results)).not.toContain(delivered);
  expect(results[1]?.status).toBe('completed');
  expect(calls).toEqual(['probe b', 'apply b', 'probe b']);
});

test('formulas get the run backup, which keeps what was there before the run', async () => {
  const home = makeScratchDirectory('run');
  writeFileSync(join(home, 'f'), 'before');
  const write: Formula<Inputs, string | null> = {
    ...machine().formula('t.file'),
    probe: async (ctx) => ({
      known: true,
      found: new TextDecoder().decode((await ctx.executor.readFile(join(home, 'f'))) ?? undefined),
    }),
    async apply(ctx, i) {
      const saved = await ctx.backup('~/f');
      await ctx.executor.writeFile(join(home, 'f'), i.value, 0o644);
      return { ok: true, detail: `backup in ${saved}` };
    },
  };
  const results = await runOperations(
    {
      executor: scriptedExecutor(home),
      formulas: new Map([[write.name, write as Formula]]),
      backupDir: join(home, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [op('t.file', 'a', 'one'), op('t.file', 'b', 'two')],
  );
  expect(results.map((r) => r.detail)).toEqual([
    'backup in ~/backups/home/f',
    'backup in ~/backups/home/f',
  ]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(readFileSync(join(home, 'f'), 'utf8')).toBe('two');
  expect(readFileSync(join(home, 'backups/home/f'), 'utf8')).toBe('before');
});

test('combineOperations joins equal operations, keeps the order given, and drops requirements its owner reported true or was not selected', () => {
  const a = op('t.set', 'a');
  const b = op('t.set', 'b', 'v', ['t.set:a', 't.set:true']);
  const b2 = op('t.set', 'b', 'v', ['other.thing:x', 't.set:a']);
  expect(
    combineOperations([b, a, b2], new Set(['t.set:true']), new Set(['other.thing:x'])),
  ).toEqual([{ ...b, requires: ['t.set:a'] }, a]);
});

test('combineOperations throws on one id with different inputs, and on a requirement nobody owns', () => {
  expect(() =>
    combineOperations([op('t.set', 'a', 'one'), op('t.set', 'a', 'two')], new Set(), new Set()),
  ).toThrow('t.set:a');
  expect(() =>
    combineOperations([op('t.set', 'a', 'v', ['t.set:typo'])], new Set(), new Set()),
  ).toThrow('t.set:typo');
});

test('describeOperation gives the description runOperations reports, redacted, or the id without a formula', () => {
  const { formula } = machine();
  const formulas = new Map([['t.set', formula('t.set') as Formula]]);
  const delivered = 'delivered-secret-2';
  expect(describeOperation(formulas, op('t.set', 'a', `x ${delivered}`), [delivered])).toBe(
    `set a to x ${redacted(delivered)}`,
  );
  expect(describeOperation(formulas, op('t.missing', 'a'))).toBe('t.missing:a');
});

test('a verify that throws after a single apply keeps what the apply reported', async () => {
  const { formula } = machine();
  let probes = 0;
  const ctx = context([
    formula('t.set', {
      async probe() {
        if (++probes > 1) {
          throw new Error('the connection dropped');
        }
        return { known: true, found: null };
      },
      apply: async () => ({ ok: true, detail: 'set a' }),
    }),
  ]);
  const [result] = await runOperations(ctx, [op('t.set', 'a')]);
  expect([result?.status, result?.detail]).toEqual(['failed', 'the connection dropped; set a']);
});

test('a skipped or plan-failed operation is described by its formula, or by its id when it has none', async () => {
  const { formula } = machine();
  const ctx = context([formula('t.set', { apply: async () => ({ ok: false, detail: 'no' }) })]);
  const results = await runOperations(ctx, [
    op('t.set', 'bad'),
    op('t.set', 'child', 'v', ['t.set:bad']),
    op('t.set', 'twice'),
    op('t.set', 'twice', 'w'),
    op('t.missing', 'gone', 'v', ['t.set:bad']),
    {
      id: 't.set:odd',
      formula: 't.set',
      formulaVersion: 1,
      inputs: { key: 3 },
      requires: ['t.set:bad'],
    },
  ]);
  expect(results.map((r) => [r.status, r.operation])).toEqual([
    ['failed', 'set bad to v'],
    ['skipped', 'set child to v'],
    ['failed', 'set twice to v'],
    ['failed', 'set twice to w'],
    ['skipped', 't.missing:gone'],
    ['skipped', 't.set:odd'],
  ]);
});

test('memos are forgotten after applyMany, so each verify reads again', async () => {
  const { state, formula } = machine();
  let reads = 0;
  const ctx = context([
    formula('t.many', {
      async probe(c, i) {
        const all = await c.memo('t:all', async () => (reads++, { ...state }));
        return { known: true, found: all[i.key] ?? null };
      },
      async applyMany(_c, items) {
        for (const { inputs: i } of items) {
          state[i.key] = i.value;
        }
        return { ok: true, detail: 'set both' };
      },
    }),
  ]);
  const results = await runOperations(ctx, [op('t.many', 'a'), op('t.many', 'b')]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(reads).toBe(2);
});

test('a memo read that fails is tried again by the next probe that asks', async () => {
  const { formula } = machine();
  let reads = 0;
  const ctx = context([
    formula('t.memo', {
      async probe(c, i) {
        const all = await c.memo('t:all', async () => {
          if (++reads === 1) {
            throw new Error('brew info failed');
          }
          return { [i.key]: i.value };
        });
        return { known: true, found: all[i.key] ?? null };
      },
    }),
  ]);
  const results = await runOperations(ctx, [op('t.memo', 'a'), op('t.memo', 'b')]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', 'brew info failed'],
    ['completed', 'already holds'],
  ]);
  expect(reads).toBe(2);
});

test('a secret that begins another is removed after the longer one, so no tail is left', async () => {
  const short = 'abcd1234';
  const long = 'abcd1234wxyz';
  const { formula } = machine();
  const ctx = context(
    [formula('t.set', { apply: async () => ({ ok: false, detail: `saw ${long}` }) })],
    { secrets: [short, long] },
  );
  const [result] = await runOperations(ctx, [op('t.set', 'a')]);
  expect(result?.detail).toBe(`saw ${redacted(long)}`);
});

test('an input value redaction removed is removed from findings as structure, even where JSON escapes it', async () => {
  const secret = 'pa55"word\nvalue';
  const formula: Formula<{ name: string; password: string }, null> = {
    name: 't.account',
    version: 1,
    privilege: 'user',
    inputs: z.object({ name: z.string(), password: z.string() }),
    subject: (i) => i.name,
    describe: (i) => `create ${i.name}`,
    probe: async () => ({ known: false, reason: 'odd', findings: { echoed: secret } }),
    check: () => false,
    apply: async () => ({ ok: true, detail: '' }),
  };
  const home = makeScratchDirectory('run');
  const [result] = await runOperations(
    {
      executor: scriptedExecutor(home),
      formulas: new Map([[formula.name, formula as Formula]]),
      backupDir: join(home, 'b'),
      secrets: [],
      starting: async () => {},
    },
    [operation(formula, { name: 'ada', password: secret })],
  );
  expect(result?.detail).not.toContain(JSON.stringify(secret).slice(1, -1));
  expect(result?.detail).toContain(redacted(secret));
});

test('inputs that do not parse still have what redaction removes from them removed from the result', async () => {
  const secret = 'pa55word-value';
  const formula: Formula<{ name: string; password: string }, null> = {
    name: 't.account',
    version: 1,
    privilege: 'user',
    inputs: z.object({
      name: z.string(),
      password: z.string().min(100, { error: (issue) => `got ${issue.input as string}` }),
    }),
    subject: (i) => i.name,
    describe: (i) => `create ${i.name}`,
    probe: async () => ({ known: true, found: null }),
    check: () => false,
    apply: async () => ({ ok: true, detail: '' }),
  };
  const home = makeScratchDirectory('run');
  const [result] = await runOperations(
    {
      executor: scriptedExecutor(home),
      formulas: new Map([[formula.name, formula as Formula]]),
      backupDir: join(home, 'b'),
      secrets: [],
      starting: async () => {},
    },
    [
      {
        id: 't.account:ada',
        formula: 't.account',
        formulaVersion: 1,
        inputs: { name: 'ada', password: secret },
        requires: [],
      },
    ],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(redacted(secret));
  expect(result?.detail).not.toContain(secret);
});

test('each result is handed to `ended` as it lands, once, in the order the run reached it', async () => {
  const { formula } = machine();
  const failing = formula('t.fail', {
    async apply() {
      return { ok: false, detail: 'it broke' };
    },
  });
  const ended: string[] = [];
  const ctx = context([formula('t.set'), failing], {
    starting: async (id) => {
      ended.push(`working ${id}`);
    },
    ended: async (result) => {
      ended.push(`${result.status} ${result.id}`);
    },
  });
  const results = await runOperations(ctx, [
    op('t.set', 'a'),
    op('t.fail', 'b'),
    op('t.set', 'c', 'v', ['t.fail:b']),
    op('t.set', 'd'),
  ]);
  expect(ended).toEqual([
    'working t.set:a',
    'completed t.set:a',
    'working t.fail:b',
    'failed t.fail:b',
    'skipped t.set:c',
    'working t.set:d',
    'completed t.set:d',
  ]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'failed', 'skipped', 'completed']);
});

test('`starting` and `ended` name each operation by its position in the list given', async () => {
  const { formula } = machine();
  const seen: string[] = [];
  const ctx = context([formula('t.set')], {
    starting: async (id, _description, index) => {
      seen.push(`working ${id} ${index}`);
    },
    ended: (result, index) => {
      seen.push(`${result.status} ${result.id} ${index}`);
    },
  });
  await runOperations(ctx, [
    op('t.set', 'c', 'v', ['t.set:b']),
    op('t.set', 'b'),
    { ...op('t.set', 'a'), formulaVersion: 2 },
  ]);
  expect(seen).toEqual([
    'working t.set:b 1',
    'completed t.set:b 1',
    'working t.set:c 0',
    'completed t.set:c 0',
    'failed t.set:a 2',
  ]);
});

test('an operation that fails before it starts is handed to `ended` without `starting`', async () => {
  const { formula } = machine();
  const seen: string[] = [];
  const ctx = context([formula('t.set')], {
    starting: async (id) => {
      seen.push(`working ${id}`);
    },
    ended: (result) => {
      seen.push(`${result.status} ${result.id}`);
    },
  });
  await runOperations(ctx, [{ ...op('t.set', 'a'), formulaVersion: 2 }]);
  expect(seen).toEqual(['failed t.set:a']);
});

/**
 * A formula over the machine whose recorded form names what the probe that decided it found, and
 * a context that collects what each operation keeps, by id.
 */
function keeping(state: Record<string, string> = {}) {
  const m = machine(state);
  // Each probe finds the value and how many probes came before, so a test sees which probe it was.
  let probes = 0;
  const recording = (name: string, overrides: Partial<Formula<Inputs, string | null>> = {}) =>
    m.formula(name, {
      async probe(_ctx, i) {
        probes += 1;
        return { known: true, found: state[i.key] ?? null };
      },
      drift: {
        recorded: z.strictObject({
          key: z.string(),
          found: z.string().nullable(),
          probe: z.number(),
        }),
        record: (i, found) => ({ key: i.key, found, probe: probes }),
        probe: async () => ({ known: true, found: null }),
        holds: () => true,
      },
      ...overrides,
    });
  const kept: Record<string, Kept> = {};
  const collect = {
    ended: (result: { id: string }, _index: number, k: Kept) => void (kept[result.id] = k),
  };
  return { ...m, recording, kept, collect };
}

test('an operation found already true keeps a recorded form of what its first probe found', async () => {
  const { recording, kept, collect } = keeping({ a: 'v' });
  await runOperations(context([recording('t.set')], collect), [op('t.set', 'a')]);
  expect(kept['t.set:a']).toEqual({
    kind: 'record',
    formula: 't.set',
    formulaVersion: 1,
    recorded: { key: 'a', found: 'v', probe: 1 },
  });
});

test('an applied operation keeps a recorded form of what its verify probe found', async () => {
  const { recording, kept, collect } = keeping();
  await runOperations(context([recording('t.set')], collect), [op('t.set', 'a')]);
  expect(kept['t.set:a']).toMatchObject({
    kind: 'record',
    recorded: { key: 'a', found: 'v', probe: 2 },
  });
});

test('each operation applied in an applyMany keeps what its own verify probe found', async () => {
  const { state, recording, kept, collect } = keeping({ c: 'v' });
  const batched = recording('t.set', {
    async applyMany(_ctx, items) {
      for (const { inputs: i } of items) {
        state[i.key] = i.value;
      }
      return { ok: true, detail: 'set together' };
    },
  });
  await runOperations(context([batched], collect), [
    op('t.set', 'a', 'x'),
    op('t.set', 'b', 'y'),
    op('t.set', 'c'),
  ]);
  // Probes 1-3 decide a, b, and c; the verifies of a and b are probes 4 and 5.
  expect(kept).toMatchObject({
    't.set:a': { kind: 'record', recorded: { key: 'a', found: 'x', probe: 4 } },
    't.set:b': { kind: 'record', recorded: { key: 'b', found: 'y', probe: 5 } },
    't.set:c': { kind: 'record', recorded: { key: 'c', found: 'v', probe: 3 } },
  });
});

test('a failed operation and one skipped behind it keep nothing', async () => {
  const { recording, kept, collect } = keeping();
  const failing = recording('t.fail', {
    async apply() {
      return { ok: false, detail: 'it broke' };
    },
  });
  await runOperations(context([recording('t.set'), failing], collect), [
    op('t.fail', 'a'),
    op('t.set', 'b', 'v', ['t.fail:a']),
  ]);
  expect(kept).toEqual({ 't.fail:a': { kind: 'none' }, 't.set:b': { kind: 'none' } });
});

test('an operation whose verify fails keeps nothing', async () => {
  const { recording, kept, collect } = keeping();
  const stuck = recording('t.set', {
    async apply() {
      return { ok: true, detail: 'did nothing' };
    },
  });
  await runOperations(context([stuck], collect), [op('t.set', 'a')]);
  expect(kept['t.set:a']).toEqual({ kind: 'none' });
});

test('a throw from `ended` ends the run with that error', async () => {
  const { formula } = machine();
  const ctx = context([formula('t.set')], {
    ended: () => {
      throw new Error('the log is gone');
    },
  });
  await expect(runOperations(ctx, [op('t.set', 'a')])).rejects.toThrow('the log is gone');
});

for (const mark of ['attended', 'barrier'] as const) {
  test(`a failed ${mark} operation skips every operation not yet started, naming it`, async () => {
    const { calls, formula } = machine();
    const failing = formula('t.fail', {
      async apply() {
        return { ok: false, detail: 'locked out' };
      },
    });
    const results = await runOperations(context([formula('t.set'), failing]), [
      op('t.set', 'a'),
      { ...op('t.fail', 'gate'), [mark]: true },
      op('t.set', 'b'),
      op('t.set', 'c', 'v', ['t.set:a']),
    ]);
    expect(results.map((r) => [r.id, r.status, r.detail])).toEqual([
      ['t.set:a', 'completed', 'set a'],
      ['t.fail:gate', 'failed', 'locked out'],
      ['t.set:b', 'skipped', 'the run stopped when t.fail:gate failed'],
      ['t.set:c', 'skipped', 'the run stopped when t.fail:gate failed'],
    ]);
    expect(calls.filter((c) => c.startsWith('apply'))).toEqual(['apply a']);
  });

  test(`${mark === 'attended' ? 'an' : 'a'} ${mark} operation that completes lets the run carry on`, async () => {
    const { formula } = machine();
    const results = await runOperations(context([formula('t.set')]), [
      { ...op('t.set', 'gate'), [mark]: true },
      op('t.set', 'b'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  });

  test(`${mark === 'attended' ? 'an' : 'a'} ${mark} operation is applied alone, never in an applyMany with others`, async () => {
    const { state, formula } = machine();
    const batches: string[][] = [];
    const many = formula('t.many', {
      async applyMany(_ctx, items) {
        batches.push(items.map((i) => i.inputs.key));
        for (const { inputs: i } of items) {
          state[i.key] = i.value;
        }
        return { ok: true, detail: 'applied' };
      },
    });
    await runOperations(context([many]), [
      op('t.many', 'a'),
      { ...op('t.many', 'gate'), [mark]: true },
      op('t.many', 'b'),
    ]);
    expect(batches).toEqual([['a', 'b'], ['gate']]);
  });
}

test('a failed operation that is neither attended nor a barrier stops nothing it does not lead to', async () => {
  const { formula } = machine();
  const failing = formula('t.fail', {
    async apply() {
      return { ok: false, detail: 'broke' };
    },
  });
  const results = await runOperations(context([formula('t.set'), failing]), [
    op('t.fail', 'x'),
    op('t.set', 'b'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
});

test.each(['probe', 'apply', 'verify'] as const)(
  'a program that may still run after the %s leaves the outcome unknown and stops the run',
  async (part) => {
    const { calls, formula } = machine();
    const running = async () => {
      throw new OutcomeUnknownError('it may still run');
    };
    let probes = 0;
    const escaped = formula('t.escaped', {
      ...(part === 'apply' && { apply: running }),
      ...(part !== 'apply' && {
        probe: async () => {
          probes += 1;
          return probes === (part === 'probe' ? 1 : 2) ? running() : { found: null, known: true };
        },
      }),
    });
    const results = await runOperations(context([formula('t.set'), escaped]), [
      op('t.escaped', 'x'),
      op('t.set', 'b'),
    ]);
    expect(results).toMatchObject([
      {
        detail: expect.stringContaining('it may still run'),
        outcomeUnknown: true,
        status: 'failed',
      },
      {
        detail: 'the run stopped because the outcome of t.escaped:x is unknown',
        status: 'skipped',
      },
    ]);
    expect(calls).not.toContain('apply b');
  },
);

test('a caller that ends the run skips the operation about to start and every one not yet started', async () => {
  const { calls, formula } = machine();
  const set = formula('test.set');
  const ctx = context([set], {
    starting: async (_id, _description, index) => {
      if (index === 1) {
        throw new RunEndedError('the procedure stopped');
      }
    },
  });
  // The third waits for the second, and the last only for the first.
  const results = await runOperations(ctx, [
    operation(set, { key: 'one', value: 'x' }),
    operation(set, { key: 'two', value: 'x' }, ['test.set:one']),
    operation(set, { key: 'three', value: 'x' }, ['test.set:two']),
    operation(set, { key: 'four', value: 'x' }, ['test.set:one']),
  ]);
  expect(calls).toEqual(['probe one', 'apply one', 'probe one']);
  expect(results.map(({ detail, status }) => [status, detail])).toEqual([
    ['completed', 'set one'],
    ['skipped', 'the procedure stopped'],
    ['skipped', 'the procedure stopped'],
    ['skipped', 'the procedure stopped'],
  ]);
});

test('a caller that ends the run once keeps the rest of a batch from starting, and what had started completes', async () => {
  const { calls, formula, state } = machine();
  const batches: string[][] = [];
  const many = formula('t.many', {
    async applyMany(_ctx, items) {
      batches.push(items.map(({ inputs: { key } }) => key));
      for (const { inputs: i } of items) {
        state[i.key] = i.value;
      }
      return { ok: true, detail: 'applied' };
    },
  });
  const ctx = context([many], {
    starting: async (_id, _description, index) => {
      if (index === 1) {
        throw new RunEndedError('the procedure stopped');
      }
    },
  });
  const results = await runOperations(ctx, [
    op('t.many', 'a'),
    op('t.many', 'b'),
    op('t.many', 'c'),
    op('t.many', 'd'),
  ]);
  expect(batches).toEqual([['a']]);
  expect(calls).toEqual(['probe a', 'probe a']);
  expect(results.map(({ detail, status }) => [status, detail])).toEqual([
    ['completed', 'applied'],
    ['skipped', 'the procedure stopped'],
    ['skipped', 'the procedure stopped'],
    ['skipped', 'the procedure stopped'],
  ]);
});
