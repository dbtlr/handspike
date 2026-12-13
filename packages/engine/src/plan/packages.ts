import { isDeepStrictEqual } from 'node:util';

import { operation } from '../formula/formula.js';
import { packageFormula } from '../formulas/packages.js';
import { matchesPackage } from '../packages/brew.js';
import { packageItem, packageKey, packageObservation } from '../packages/schema.js';
import type { PackageItem } from '../packages/schema.js';
import { selectionDigest } from '../packages/selection.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

function order(item: PackageItem) {
  if (item.kind !== 'tap') {
    return 1;
  }
  return item.state === 'absent' ? 2 : 0;
}

export const packagesPlanner: Planner = {
  provider: 'packages',
  async plan({ packages, host }, observations, _home, _run, discovered) {
    const items = packages?.items ?? [];
    if (host.os !== 'darwin') {
      if (items.length) {
        throw new Error('Homebrew packages require a macOS Node');
      }
      return [];
    }
    const raw = observed<unknown>(observations, 'packages');
    const data = raw === undefined ? undefined : packageObservation.parse(raw);
    const stale = data?.selection !== selectionDigest(packages);
    const checks = new Map(data?.checks.map((check) => [packageKey(check.item), check]));
    // A refused record keeps only the operation identity. Rebuild only enough
    // of the item to address its retirement, which runs no package command.
    const monitored = new Map(data?.checks.map(({ item }) => [packageKey(item), item]));
    for (const marker of data?.markers ?? []) {
      const [formula, manager, kind, name] = marker.split(':');
      const item = packageItem.parse({ manager, kind, name, state: 'present', greedy: false });
      if (formula !== packageFormula.name || marker !== operation(packageFormula, item).id) {
        throw new Error('Invalid package check identity');
      }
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
        hold =
          'writable Homebrew directories. Ask the operator to grant write access or change ownership';
      }
      const name = item.name.toLowerCase();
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
          warning +
          (stale ? 'waiting for a current package capture' : packageFormula.describe(item)),
        op: { ...op, requires },
        ...(hold ? { hold } : {}),
      });
    }
    for (const item of monitored.values()) {
      const input = { retire: true, item } as const;
      changes.push({
        provider: 'packages',
        action: 'remove',
        item: item.name,
        detail: packageFormula.describe(input),
        op: operation(packageFormula, input),
      });
    }
    return changes;
  },
};
