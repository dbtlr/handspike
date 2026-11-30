import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { operation } from './formula.js';
import type { Formula } from './formula.js';

function formula<I>(inputs: z.ZodType<I, I>, subject: (i: I) => string): Formula<I, null> {
  return {
    name: 't.thing',
    version: 1,
    privilege: 'user',
    inputs,
    subject,
    describe: () => 'thing',
    probe: async () => ({ known: true, found: null }),
    check: () => true,
    apply: async () => ({ ok: true, detail: '' }),
  };
}

test('an operation carries its inputs as parsed, and its id is the formula and the subject', () => {
  const f = formula(z.object({ name: z.string().trim() }), (i) => i.name);
  expect(operation(f, { name: '  jq ' }, ['t.other:x'])).toEqual({
    id: 't.thing:jq',
    formula: 't.thing',
    formulaVersion: 1,
    inputs: { name: 'jq' },
    requires: ['t.other:x'],
  });
});

test('an operation names the version of the formula it was built from', () => {
  const f = { ...formula(z.strictObject({ name: z.string() }), (i) => i.name), version: 2 };
  expect(operation(f, { name: 'jq' }).formulaVersion).toBe(2);
});

test('operation throws on inputs the schema rejects', () => {
  const f = formula(z.object({ name: z.string() }), (i) => i.name);
  expect(() => operation(f, { name: 3 } as unknown as { name: string })).toThrow();
});

test('operation throws on a schema whose second parse changes the inputs', () => {
  const f = formula(
    z.object({ n: z.number() }).transform((i) => ({ n: i.n + 1 })) as unknown as z.ZodType<
      { n: number },
      { n: number }
    >,
    (i) => String(i.n),
  );
  expect(() => operation(f, { n: 1 })).toThrow('its inputs change when parsed again');
});

test('operation throws on a subject that carries a secret', () => {
  const f = formula(z.object({ key: z.string() }), (i) => i.key);
  expect(() => operation(f, { key: `ghp_${'a'.repeat(30)}` })).toThrow('carries a secret');
});
