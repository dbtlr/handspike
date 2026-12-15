import { isDeepStrictEqual } from 'node:util';

import { operation } from '../formula/formula.js';
import { miseEntryHolds, packageFormula } from '../formulas/packages.js';
import { matchesPackage } from '../packages/brew.js';
import { handspikeMiseFile, miseOverride } from '../packages/mise.js';
import {
  brewItem,
  canonicalPackageName,
  miseItem,
  packageKey,
  packageObservation,
  selectedItems,
} from '../packages/schema.js';
import type { BrewItem, MiseItem, PackageItem, PackageObservation } from '../packages/schema.js';
import { selectionDigest } from '../packages/selection.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

function order(item: BrewItem) {
  if (item.kind !== 'tap') {
    return 1;
  }
  return item.state === 'absent' ? 2 : 0;
}

/** The operation that retires the check of an item no longer declared. It runs no command. */
function retirement(item: PackageItem): Change {
  const input = { retire: true, item } as const;
  return {
    provider: 'packages',
    action: 'remove',
    item: item.name,
    detail: packageFormula.describe(input),
    op: operation(packageFormula, input),
  };
}

/**
 * Rebuilds only enough of an item from a refused record's operation identity to address its
 * retirement, which runs no package command.
 */
function markerItem(marker: string): PackageItem {
  const prefix = `${packageFormula.name}:`;
  const rest = marker.startsWith(prefix) ? marker.slice(prefix.length) : '';
  let item: PackageItem;
  if (rest.startsWith('mise:')) {
    item = miseItem.parse({ manager: 'mise', name: rest.slice('mise:'.length), state: 'present' });
  } else {
    const [manager, kind, name] = rest.split(':');
    item = brewItem.parse({ manager, kind, name, state: 'present', greedy: false });
  }
  if (marker !== operation(packageFormula, item).id) {
    throw new Error('Invalid package check identity');
  }
  return item;
}

function planBrew(
  items: BrewItem[],
  data: PackageObservation | undefined,
  stale: boolean,
  discovered: ReadonlyMap<string, string> | undefined,
): Change[] {
  const checks = new Map(data?.checks.map((check) => [packageKey(check.item), check]));
  const monitored = new Map<string, PackageItem>(
    data?.checks.map(({ item }) => [packageKey(item), item]),
  );
  for (const marker of data?.markers ?? []) {
    const item = markerItem(marker);
    monitored.set(packageKey(item), item);
  }
  const changes: Change[] = [];
  const taps = new Map<string, string>();
  const removals = new Map<string, string[]>();
  for (const item of items.toSorted((a, b) => order(a) - order(b))) {
    const key = packageKey(item);
    const check = checks.get(key);
    monitored.delete(key);
    const row = data?.rows.find((entry) => matchesPackage(entry, item));
    const op = operation(packageFormula, item);
    const absent = item.state === 'absent';
    const upgrade = item.version === 'latest' && row?.outdated;
    const tracked =
      check &&
      isDeepStrictEqual(item, check.item) &&
      isDeepStrictEqual(row?.versions, check.versions);
    const marker = data?.markers.includes(op.id);
    if (
      !stale &&
      !marker &&
      !discovered?.has(op.id) &&
      (absent ? !row && !check : tracked && !upgrade)
    ) {
      continue;
    }
    const write = absent ? Boolean(row) : !row || upgrade;
    const warning = data?.otherOwner
      ? 'Warning: another account owns Homebrew. Ownership will be left unchanged. '
      : '';
    let hold;
    if (stale) {
      hold = 'a current package capture';
    } else if (data?.installed && !data.writable && write) {
      hold = 'packages:brew:write-access';
    }
    const name = canonicalPackageName(item.kind, item.name);
    const tap = name.split('/').slice(0, -1).join('/');
    const prerequisite = taps.get(tap);
    let requires: string[] = [];
    if (item.kind === 'tap') {
      if (absent) {
        requires = removals.get(name) ?? [];
      } else {
        taps.set(name, op.id);
      }
    } else if (absent) {
      const group = removals.get(tap) ?? [];
      group.push(op.id);
      removals.set(tap, group);
    } else if (prerequisite) {
      requires.push(prerequisite);
    }
    const action = row ? 'update' : 'install';
    changes.push({
      provider: 'packages',
      item: item.name,
      action: absent ? 'remove' : action,
      detail:
        warning + (stale ? 'waiting for a current package capture' : packageFormula.describe(item)),
      op: { ...op, requires },
      ...(hold ? { hold } : {}),
    });
  }
  return [...changes, ...[...monitored.values()].map(retirement)];
}

/** The hold that names a mise configuration Handspike leaves alone, such as `~/.config/mise/config.toml`. */
export const miseOverrideHold = (file: string) => `packages:mise:override:${file}`;

/** The hold for mise work while the Agent reports no mise, as one from before mise does. */
export const miseReportHold = 'an Agent that reports mise';

function planMise(
  items: MiseItem[],
  data: PackageObservation | undefined,
  skipped: boolean,
  digest: string,
  discovered: ReadonlyMap<string, string> | undefined,
): Change[] {
  const mise = data?.mise;
  // An Agent from before mise reports Homebrew alone, or skips packages off macOS: mise stays
  // unobserved, never missing.
  const waiting = skipped || (data !== undefined && mise === undefined);
  const stale = !waiting && mise?.selection !== digest;
  const checks = new Map(mise?.checks.map((check) => [check.item.name, check]));
  const monitored = new Map<string, PackageItem>(mise?.checks.map(({ item }) => [item.name, item]));
  for (const marker of mise?.markers ?? []) {
    const item = markerItem(marker);
    monitored.set(item.name, item);
  }
  const changes: Change[] = [];
  for (const item of items) {
    const check = checks.get(item.name);
    monitored.delete(item.name);
    const op = operation(packageFormula, item);
    const tool = mise?.tools.find((entry) => entry.name === item.name);
    const row = mise?.rows.find((entry) => entry.name === item.name);
    const absent = item.state === 'absent';
    const ours = tool?.files.includes(handspikeMiseFile) ?? false;
    const settled = absent
      ? !check && !ours && !tool?.prunable.length && !tool?.files.length
      : check !== undefined &&
        isDeepStrictEqual(item, check.item) &&
        tool !== undefined &&
        miseEntryHolds(item, tool) &&
        !(item.version === 'latest' && row?.outdated);
    if (
      !waiting &&
      !stale &&
      !mise?.markers.includes(op.id) &&
      !discovered?.has(op.id) &&
      settled
    ) {
      continue;
    }
    const other = absent
      ? tool?.files.find((file) => file !== handspikeMiseFile)
      : tool && (miseOverride(tool) ?? undefined);
    let hold;
    let detail = packageFormula.describe(item);
    if (waiting) {
      hold = miseReportHold;
      detail = 'waiting for an Agent that reports mise';
    } else if (stale) {
      hold = 'a current package capture';
      detail = 'waiting for a current package capture';
    } else if (other !== undefined) {
      hold = miseOverrideHold(other);
      detail = `${other} asks for ${item.name}, so Handspike leaves it alone; change that file`;
    } else if (mise?.installed && !mise.writable) {
      hold = 'packages:mise:write-access';
    }
    changes.push({
      provider: 'packages',
      item: item.name,
      action: absent ? 'remove' : row ? 'update' : 'install',
      detail,
      op,
      ...(hold ? { hold } : {}),
    });
  }
  return [...changes, ...[...monitored.values()].map(retirement)];
}

export const packagesPlanner: Planner = {
  provider: 'packages',
  async plan({ packages, host }, observations, _home, _run, discovered) {
    const items = selectedItems(packages);
    const brew = items.filter((item) => item.manager === 'brew');
    const mise = items.filter((item) => item.manager === 'mise');
    const raw = observed<unknown>(observations, 'packages');
    const data = raw === undefined ? undefined : packageObservation.parse(raw);
    const changes: Change[] = [];
    if (host.os === 'darwin') {
      const stale = data?.selection !== selectionDigest(packages, 'brew');
      changes.push(...planBrew(brew, data, stale, discovered));
    } else if (brew.length) {
      throw new Error('Homebrew packages require a macOS Node');
    }
    const skipped = observations.get('packages')?.status === 'skipped';
    changes.push(...planMise(mise, data, skipped, selectionDigest(packages, 'mise'), discovered));
    return changes;
  },
};
