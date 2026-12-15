import { keptPackage, packageFormula } from '../../formulas/packages.js';
import { matchesPackage, readBrew } from '../../packages/brew.js';
import { readMise } from '../../packages/mise.js';
import { packageObservation } from '../../packages/schema.js';
import type { PackageScope } from '../../packages/schema.js';
import { selectionDigest } from '../../packages/selection.js';
import type { CaptureContext, CaptureSource } from '../types.js';

/** The checks and markers the Agent keeps for one manager's items. */
function keptOf(ctx: CaptureContext, manager: 'brew' | 'mise') {
  const kept = (ctx.kept ?? []).filter((entry) => entry.formula === packageFormula.name);
  const prefix = `${packageFormula.name}:${manager}:`;
  return {
    any: kept.some((entry) => entry.thing.startsWith(prefix)),
    checks: kept.flatMap((entry) => {
      const check = keptPackage(entry);
      return check?.item.manager === manager ? [check] : [];
    }),
    markers: kept
      .filter((entry) => entry.recorded === null && entry.thing.startsWith(prefix))
      .map((entry) => entry.thing),
  };
}

/** Homebrew's part: the fields an Agent from before mise reported, read only on macOS. */
async function brewPart(ctx: CaptureContext, scope: PackageScope) {
  const { checks, markers } = keptOf(ctx, 'brew');
  const selection = selectionDigest(scope, 'brew');
  const empty = { installed: false, otherOwner: false, writable: false, rows: [] };
  if (ctx.host.os !== 'darwin' || (!scope.inventory && !scope.items.length)) {
    return { selection, checks, markers, ...empty };
  }
  const reading = await readBrew(ctx.executor, scope.items);
  const rows = reading.rows.flatMap((row) => {
    const declared = scope.items.some((item) => matchesPackage(row, item));
    if (!declared && !scope.inventory) {
      return [];
    }
    const installedByHandspike = checks.some(
      (check) =>
        check.installedByHandspike &&
        check.item.manager === 'brew' &&
        matchesPackage(row, check.item),
    );
    return [{ ...row, declared, installedByHandspike }];
  });
  return { ...reading, selection, rows, checks, markers };
}

/** mise's part, on every Node where it is in a known folder. */
async function misePart(ctx: CaptureContext, scope: PackageScope) {
  const { checks, markers } = keptOf(ctx, 'mise');
  const items = scope.mise ?? [];
  const selection = selectionDigest(scope, 'mise');
  if (!scope.inventory && !items.length) {
    return { selection, checks, markers, installed: false, writable: false, rows: [], tools: [] };
  }
  const names = [...new Set([...items, ...checks.map((check) => check.item)].map((i) => i.name))];
  const reading = await readMise(ctx.executor, names);
  const rows = reading.rows.flatMap((row) => {
    const declared = items.some((item) => item.name === row.name);
    if (!declared && !scope.inventory) {
      return [];
    }
    const installedByHandspike = checks.some(
      (check) => check.installedByHandspike && check.item.name === row.name,
    );
    return [{ ...row, declared, installedByHandspike }];
  });
  return { ...reading, selection, rows, checks, markers };
}

export const packages: CaptureSource = {
  id: 'packages',
  description: 'Installed Homebrew items and mise tools, and available updates.',
  appliesTo: () => true,
  async capture(ctx) {
    const scope = ctx.packages;
    if (!scope) {
      throw new Error('No package selection');
    }
    const brew = await brewPart(ctx, scope);
    const mise = await misePart(ctx, scope);
    const nothing = !scope.inventory && !scope.items.length && !scope.mise?.length;
    if (nothing && !keptOf(ctx, 'brew').any && !keptOf(ctx, 'mise').any) {
      return { status: 'absent', summary: 'Package reporting disabled' };
    }
    const data = packageObservation.parse({ ...brew, mise });
    const parts = [];
    if (ctx.host.os === 'darwin') {
      parts.push(brew.installed ? `${brew.rows.length} Homebrew items` : 'Homebrew absent');
    }
    parts.push(mise.installed ? `${mise.rows.length} mise tools` : 'mise absent');
    return {
      status: 'captured',
      summary: nothing ? 'Package reporting disabled' : parts.join(', '),
      data,
    };
  },
};
