import { z } from 'zod';

import type { KeptThing } from '../formula/drift.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import { brewAdapter, isOutdated, matchesPackage, namesake } from '../packages/brew.js';
import type { BrewInstall, BrewRow } from '../packages/brew.js';
import { packageItem, packageKey } from '../packages/schema.js';
import type { PackageItem } from '../packages/schema.js';

/** A withdrawn declaration: its check retires and the item stays as it is. */
const retireInputs = z.strictObject({ retire: z.literal(true), item: packageItem });
const packageInputs = z.union([packageItem, retireInputs]);
export type PackageInputs = z.infer<typeof packageInputs>;

export type PackageFound =
  | { retire: true }
  | {
      /** Null when Homebrew is not installed in a known tree. */
      install: BrewInstall | null;
      /** The installed row that is exactly the declared item, or null. */
      row: BrewRow | null;
      installedByHandspike: boolean;
    };

/** The recorded form: the declaration, the versions it reached, and whether handspike installed it. */
const packageRecorded = z.strictObject({
  item: packageItem,
  versions: z.array(z.string()),
  installedByHandspike: z.boolean(),
});
type PackageRecorded = z.infer<typeof packageRecorded>;

/** What `apply` hands its verification after a verified install command. */
const installWritten = z.object({ installed: z.literal(true) });

const name = 'packages.item';
const version = 1;

const label = (item: PackageItem) => `${item.manager} ${item.kind} ${item.name}`;

const unknown = (item: PackageItem, reason: string): Probed<never> => ({
  known: false,
  reason,
  findings: { manager: item.manager, kind: item.kind, name: item.name },
});

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : 'Homebrew could not be read';

/**
 * Where Homebrew is and what it has installed, read locally and offline, shared by every probe of
 * a run or drift pass. A failure rejects; it never reads as nothing installed.
 */
async function observe(ctx: FormulaContext, item?: PackageItem) {
  const install =
    item === undefined
      ? await ctx.memo('packages:brew:locate', () => brewAdapter.locate(ctx.executor))
      : await brewAdapter.locate(ctx.executor, [item]);
  const rows =
    install === null
      ? []
      : await ctx.memo('packages:brew:installed', () =>
          brewAdapter.installed(ctx.executor, install),
        );
  return { install, rows };
}

/**
 * Whether brew reports an update for the installed row. A greedy cask is asked about alone and
 * greedily; everything else shares brew's default check.
 */
function outdated(ctx: FormulaContext, install: BrewInstall, item: PackageItem, row: BrewRow) {
  const greedy = item.kind === 'cask' && item.greedy;
  return greedy
    ? ctx.memo(`packages:brew:outdated:greedy:${row.name}`, () =>
        brewAdapter.outdated(ctx.executor, install, [row.name]),
      )
    : ctx.memo('packages:brew:outdated', () => brewAdapter.outdated(ctx.executor, install));
}

/** True when the item's declaration asks for a change to what was found. */
function needsChange(item: PackageItem, row: BrewRow | null) {
  if (item.state === 'absent') {
    return row !== null;
  }
  return row === null || (item.version === 'latest' && row.outdated);
}

/**
 * Whether handspike installed the item: a verified install in this run, or kept evidence of an
 * earlier one while the item is still installed. Taking an existing installation under
 * management, and upgrading it, are not installs.
 */
function installedByHandspike(ctx: FormulaContext, item: PackageItem, row: BrewRow | null) {
  if (row === null) {
    return false;
  }
  if (installWritten.safeParse(ctx.written).success) {
    return true;
  }
  const prior = ctx.previous?.get(`${name}:${packageKey(item)}`);
  return prior !== undefined && keptPackage(prior)?.installedByHandspike === true;
}

async function probeItem(ctx: FormulaContext, item: PackageItem): Promise<Probed<PackageFound>> {
  let seen;
  try {
    seen = await observe(ctx, item);
  } catch (error) {
    return unknown(item, messageOf(error));
  }
  const { install, rows } = seen;
  if (install === null) {
    return item.state === 'absent'
      ? { known: true, found: { install, row: null, installedByHandspike: false } }
      : unknown(
          item,
          'Homebrew is not installed; prepare it with the setup recipe, then plan again',
        );
  }
  let row = rows.find((r) => matchesPackage(r, item)) ?? null;
  const other = row === null && item.state === 'present' ? namesake(rows, item) : undefined;
  if (other !== undefined) {
    return unknown(
      item,
      `${item.name} is not installed, but ${other.name} is installed under the same name; declare it by its full name`,
    );
  }
  if (row !== null && item.version === 'latest') {
    try {
      row = { ...row, outdated: isOutdated(row, await outdated(ctx, install, item, row)) };
    } catch (error) {
      return unknown(item, messageOf(error));
    }
  }
  if (needsChange(item, row) && !install.writable) {
    return unknown(
      item,
      'the managed account cannot write to Homebrew; grant it write access or change the owner, then plan again',
    );
  }
  return {
    known: true,
    found: { install, row, installedByHandspike: installedByHandspike(ctx, item, row) },
  };
}

/**
 * One declared package (docs/packages.md). Without a version, a missing item is installed and an
 * installed one is left at its version. `latest` also upgrades an item brew reports outdated,
 * greedily only for a cask that opts in. `absent` removes the item only when it is installed.
 * A retired declaration completes without reading or changing anything. Every change acts on the
 * one named item, and is held when the managed account cannot write to Homebrew.
 */
export const packageFormula: Formula<PackageInputs, PackageFound> = {
  name,
  version,
  privilege: 'user',
  inputs: packageInputs,
  subject: (inputs) => packageKey('retire' in inputs ? inputs.item : inputs),
  describe(inputs) {
    if ('retire' in inputs) {
      return `retire the check of ${label(inputs.item)}`;
    }
    if (inputs.state === 'absent') {
      return `remove ${label(inputs)}`;
    }
    return `${inputs.version === 'latest' ? 'install or upgrade' : 'install'} ${label(inputs)}`;
  },
  probe: (ctx, inputs) =>
    'retire' in inputs
      ? Promise.resolve({ known: true, found: { retire: true } })
      : probeItem(ctx, inputs),
  check: (inputs, found) =>
    'retire' in inputs || 'retire' in found || !needsChange(inputs, found.row),
  async apply(ctx, inputs, found) {
    if ('retire' in inputs || 'retire' in found || found.install === null) {
      return { ok: false, detail: 'nothing to change' };
    }
    const { install, row } = found;
    if (inputs.state === 'absent') {
      return brewAdapter.remove(ctx.executor, install, inputs, row ?? undefined);
    }
    if (row !== null) {
      return brewAdapter.upgrade(ctx.executor, install, inputs, row);
    }
    const installed = await brewAdapter.install(ctx.executor, install, inputs);
    return installed.ok
      ? { ...installed, written: new Map([[0, { installed: true }]]) }
      : installed;
  },
  // What was reached is the installed versions, read again locally: a newer release is not drift,
  // and a recheck never asks for one. A removal or a withdrawal retires the record.
  drift: {
    recorded: packageRecorded,
    record(inputs, found) {
      if ('retire' in inputs || 'retire' in found || inputs.state === 'absent' || !found.row) {
        return null;
      }
      return {
        item: inputs,
        versions: found.row.versions,
        installedByHandspike: found.installedByHandspike,
      };
    },
    async probe(ctx, recorded) {
      const { install, rows } = await observe(ctx);
      const row = rows.find((r) => matchesPackage(r, recorded.item)) ?? null;
      return {
        known: true,
        found: { install, row, installedByHandspike: recorded.installedByHandspike },
      };
    },
    holds: (recorded, found) =>
      !('retire' in found) &&
      found.row !== null &&
      recorded.versions.every((v) => found.row!.versions.includes(v)),
  } satisfies Drift<PackageInputs, PackageFound, PackageRecorded>,
};

/**
 * What the Agent keeps for a package it manages, for capture: the declaration, the versions it
 * reached, and whether handspike installed it. Undefined for any other thing, a marker, or a
 * record of another version of the formula.
 */
export function keptPackage(
  thing: KeptThing,
): { item: PackageItem; versions: string[]; installedByHandspike: boolean } | undefined {
  if (thing.formula !== name || thing.formulaVersion !== version || thing.recorded === null) {
    return undefined;
  }
  const parsed = packageRecorded.safeParse(thing.recorded);
  return parsed.success ? parsed.data : undefined;
}
