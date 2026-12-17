import { z } from 'zod';

import {
  aptItem,
  brewItem,
  miseItem,
  miseOptions,
  networkPackage,
  packageKey,
  canAutoUpdate,
} from '../packages/schema.js';
import { scriptDefaults, scriptInputs } from './scripts.js';
import type { Script } from './scripts.js';
import { selectValue, scopedField } from './values.js';
import type { Origin, Scoped } from './values.js';

const permission = { changesNetwork: z.boolean().optional(), autoUpdate: z.boolean().optional() };

const brewDeclaration = z
  .strictObject({
    ...permission,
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
  .pipe(brewItem.safeExtend(permission));

const miseDeclaration = z
  .strictObject({
    ...permission,
    manager: z.literal('mise'),
    name: z.string(),
    state: z.enum(['present', 'absent']).default('present'),
    version: z.string().optional(),
    options: miseOptions.optional(),
  })
  .pipe(miseItem.safeExtend(permission));

// An apt item has no kind and no options.
const aptDeclaration = z
  .strictObject({
    ...permission,
    manager: z.literal('apt'),
    name: z.string(),
    state: z.enum(['present', 'absent']).default('present'),
    version: z.string().optional(),
  })
  .pipe(aptItem.safeExtend(permission));

const item = z
  .discriminatedUnion('manager', [brewDeclaration, miseDeclaration, aptDeclaration])
  .refine(
    (entry) => !entry.autoUpdate || canAutoUpdate(entry),
    'autoUpdate: true requires latest or a version range',
  )
  .refine(
    (entry) => !entry.autoUpdate || !(entry.changesNetwork || networkPackage(entry)),
    'Network changes require an attended apply. Remove autoUpdate from this item.',
  );

/** How apt changes reach sudo (docs/packages.md, "Authorize apt changes"). */
export const aptElevation = z.enum(['sudo', 'user']);
export type AptElevation = z.infer<typeof aptElevation>;
const defaultAptElevation: AptElevation = 'sudo';

// A replacement keeps only the account and timeout options, so it stays one self-contained step.
// The script schema still validates every value it supplies.
function setupStep(name: string) {
  const { check, apply, elevation, checkAs, checkTimeoutSeconds, changeTimeoutSeconds } =
    scriptInputs.shape;
  return z
    .strictObject({
      check,
      changesNetwork: scriptInputs.shape.changesNetwork,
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
    mise: miseOptions.partial().optional(),
    apt: z.strictObject({ elevation: aptElevation.optional() }).optional(),
    setup: z
      .strictObject({
        xcode: setupStep('packages.xcode').optional(),
        homebrew: setupStep('packages.homebrew').optional(),
        mise: setupStep('packages.mise').optional(),
      })
      .optional(),
  })
  .refine(
    (doc) => new Set(doc.items.map(packageKey)).size === doc.items.length,
    'duplicate package declaration',
  );

export type PackageDocument = z.output<typeof packageDocument>;

export function composePackages(parts: Scoped<PackageDocument>[], origins: Origin[]) {
  const declarations = new Map<string, Scoped<PackageDocument['items'][number]>[]>();
  for (const { scope, value } of parts) {
    for (const entry of value.items) {
      const key = packageKey(entry);
      const choices = declarations.get(key) ?? [];
      choices.push({ scope, value: entry });
      declarations.set(key, choices);
    }
  }
  const reports = scopedField(parts, (doc) => doc.inventory);
  const ages = scopedField(parts, (doc) => doc.mise?.minimumReleaseAge);
  const minimumReleaseAge = ages.length
    ? selectValue(ages, ['packages', 'mise', 'minimumReleaseAge'], origins)
    : undefined;
  const elevations = scopedField(parts, (doc) => doc.apt?.elevation);
  const setup: Partial<Record<'xcode' | 'homebrew' | 'mise', Script>> = {};
  for (const key of ['xcode', 'homebrew', 'mise'] as const) {
    const choices = scopedField(parts, (doc) => doc.setup?.[key]);
    if (choices.length) {
      setup[key] = selectValue(choices, ['packages', 'setup', key], origins);
    }
  }
  return {
    setup,
    inventory: reports.length === 0 || selectValue(reports, ['packages', 'inventory'], origins),
    // Named apart from a scope's `apt` items, which a composition never carries.
    aptElevation: elevations.length
      ? selectValue(elevations, ['packages', 'apt', 'elevation'], origins)
      : defaultAptElevation,
    items: [...declarations].map(([key, choices]) => {
      const selected = selectValue(choices, ['packages', key], origins);
      return selected.manager === 'mise' &&
        selected.state === 'present' &&
        !selected.options &&
        minimumReleaseAge !== undefined
        ? { ...selected, options: { minimumReleaseAge } }
        : selected;
    }),
  };
}
