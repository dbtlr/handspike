import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { builtInFormulas, retiredFormulas } from './index.js';

/**
 * The object shapes an inputs schema accepts: the schema itself, or each branch of a union. A
 * shape that is neither is returned as it is, so the check below fails on it rather than skip it.
 */
function shapes(schema: z.ZodType): z.ZodType[] {
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    return (schema.options as z.ZodType[]).flatMap(shapes);
  }
  return [schema];
}

// ADR-0040: a formula's inputs schema rejects a key it does not know, rather than dropping it, so
// inputs meant for another version of a formula never run with a field missing.
test.each([...builtInFormulas.keys()])('%s rejects an inputs key it does not know', (name) => {
  const schema = builtInFormulas.get(name)!.inputs;
  for (const shape of shapes(schema)) {
    const parsed = shape.safeParse({ unknownKey: 1 });
    const codes = parsed.success ? [] : parsed.error.issues.map((issue) => issue.code);
    expect(codes).toContain('unrecognized_keys');
  }
});

// ADR-0032: a retired formula is one the core no longer carries out on purpose, so no formula the
// core holds is retired, and absence alone never retires one.
test('no formula the core holds is retired, and each retirement says why', () => {
  expect([...retiredFormulas.keys()].filter((name) => builtInFormulas.has(name))).toEqual([]);
  expect(retiredFormulas.size).toBeGreaterThan(0);
  for (const why of retiredFormulas.values()) {
    expect(why.length).toBeGreaterThan(0);
  }
});

test('the tool formulas the core stopped carrying out are retired', () => {
  for (const name of ['brew.formula', 'mise.tool', 'skills.folder', 'workspace.clone']) {
    expect(retiredFormulas.has(name), name).toBe(true);
  }
});
