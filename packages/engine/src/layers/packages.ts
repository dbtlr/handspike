import { z } from 'zod';

import { packageItem, packageKey } from '../packages/schema.js';
import type { PackageItem } from '../packages/schema.js';
import { scriptDefaults, scriptInputs } from './scripts.js';
import type { Script } from './scripts.js';
import { selectValue, scopedField } from './values.js';
import type { Origin, Scoped } from './values.js';

const item = z
  .strictObject({
    manager: z.literal('brew'),
    name: z.string(),
    state: z.enum(['present', 'absent']).default('present'),
    version: z.literal('latest').optional(),
    options: z
      .strictObject({
        kind: z.enum(['formula', 'cask', 'tap']).optional(),
        greedy: z.boolean().optional(),
      })
      .optional(),
  })
  .transform(({ options, ...rest }) => ({
    ...rest,
    kind: options?.kind ?? 'formula',
    greedy: options?.greedy ?? false,
  }))
  .pipe(packageItem);

// A replacement keeps only the account and timeout options, so it stays one self-contained step.
// The script schema still validates every value it supplies.
function setupStep(name: string) {
  const { check, apply, elevation, checkAs, checkTimeoutSeconds, changeTimeoutSeconds } =
    scriptInputs.shape;
  return z
    .strictObject({
      check,
      apply: apply.unwrap(),
      elevation,
      checkAs,
      checkTimeoutSeconds: checkTimeoutSeconds.default(scriptDefaults.checkTimeoutSeconds),
      changeTimeoutSeconds: changeTimeoutSeconds.default(scriptDefaults.changeTimeoutSeconds),
    })
    .transform((value): z.input<typeof scriptInputs> => ({
      ...value,
      name,
      state: 'present',
      inputs: {},
      outputs: [],
    }))
    .pipe(scriptInputs);
}

export const packageDocument = z
  .strictObject({
    items: z.array(item).default([]),
    inventory: z.boolean().optional(),
    setup: z
      .strictObject({
        xcode: setupStep('packages.xcode').optional(),
        homebrew: setupStep('packages.homebrew').optional(),
      })
      .optional(),
  })
  .refine(
    (doc) => new Set(doc.items.map(packageKey)).size === doc.items.length,
    'duplicate package declaration',
  );

export type PackageDocument = z.output<typeof packageDocument>;

export function composePackages(parts: Scoped<PackageDocument>[], origins: Origin[]) {
  const declarations = new Map<string, Scoped<PackageItem>[]>();
  for (const { scope, value } of parts) {
    for (const entry of value.items) {
      const key = packageKey(entry);
      const choices = declarations.get(key) ?? [];
      choices.push({ scope, value: entry });
      declarations.set(key, choices);
    }
  }
  const reports = scopedField(parts, (doc) => doc.inventory);
  const setup: Partial<Record<'xcode' | 'homebrew', Script>> = {};
  for (const key of ['xcode', 'homebrew'] as const) {
    const choices = scopedField(parts, (doc) => doc.setup?.[key]);
    if (choices.length) {
      setup[key] = selectValue(choices, ['packages', 'setup', key], origins);
    }
  }
  return {
    setup,
    inventory: reports.length === 0 || selectValue(reports, ['packages', 'inventory'], origins),
    items: [...declarations].map(([key, choices]) =>
      selectValue(choices, ['packages', key], origins),
    ),
  };
}
