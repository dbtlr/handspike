import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { InvalidFleetFileError } from '../fleet/repo.js';
import {
  aptItem,
  brewItem,
  miseItem,
  miseOptions,
  networkPackage,
  packageKey,
  canAutoUpdate,
} from '../packages/schema.js';
import type { PlacedPackage, Placement } from './recipes.js';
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

/** An item as `packages.yaml` and a recipe's `packages` declare it. */
export const packageItem = item;
export type DeclaredPackage = z.output<typeof item>;

/** Where each package comes from: the places in `recipes.yaml` that declare it, and the scopes of `packages.yaml` that do. */
export type PackageSources = ReadonlyMap<string, { placements: Placement[]; declaredIn: string[] }>;

/**
 * Composes the scopes' `packages.yaml`. `placed` holds the packages recipe uses declare, by key,
 * which join the others as one package each. A package declared in both places must agree.
 */
export function composePackages(
  parts: Scoped<PackageDocument>[],
  origins: Origin[],
  placed: ReadonlyMap<string, PlacedPackage> = new Map(),
) {
  const declarations = new Map<string, Scoped<PackageDocument['items'][number]>[]>();
  for (const { scope, value } of parts) {
    for (const entry of value.items) {
      const key = packageKey(entry);
      const choices = declarations.get(key) ?? [];
      choices.push({ scope, value: entry });
      declarations.set(key, choices);
    }
  }
  // The effective item for a key, and the scopes of `packages.yaml` it came from. An item a recipe
  // also declares must be the same item.
  const picked = new Map<string, { value: DeclaredPackage; scopes: string[] }>();
  const pick = (key: string) => {
    const known = picked.get(key);
    if (known) {
      return known;
    }
    const choices = declarations.get(key);
    const recipe = placed.get(key);
    let chosen: { value: DeclaredPackage; scopes: string[] };
    if (choices) {
      const found: Origin[] = [];
      chosen = { value: selectValue(choices, ['packages', key], found), scopes: [] };
      origins.push(...found);
      chosen.scopes = found[0]?.scopes ?? [];
      if (recipe && !isDeepStrictEqual(chosen.value, recipe.item)) {
        throw new InvalidFleetFileError('packages.yaml', [
          `package ${key} is declared differently by ${chosen.scopes.map((scope) => `layers/${scope}/packages.yaml`).join(' and ')} and by ${recipe.sources.join(' and ')}. Declare it the same way, or in one place`,
        ]);
      }
    } else {
      chosen = { value: recipe!.item, scopes: [] };
    }
    picked.set(key, chosen);
    return chosen;
  };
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
    items: [...declarations.keys(), ...[...placed.keys()].filter((key) => !declarations.has(key))]
      .map((key) => pick(key))
      .map(({ value: selected }) =>
        selected.manager === 'mise' &&
        selected.state === 'present' &&
        !selected.options &&
        minimumReleaseAge !== undefined
          ? { ...selected, options: { minimumReleaseAge } }
          : selected,
      ),
    sources: new Map(
      [...placed].map(([key, { placements }]) => [
        key,
        { placements, declaredIn: picked.get(key)?.scopes ?? [] },
      ]),
    ) satisfies PackageSources,
  };
}
