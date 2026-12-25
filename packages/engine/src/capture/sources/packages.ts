import { keptPackage, packageFormula } from '../../formulas/packages.js';
import { appliedPolicy, policyDigest } from '../../formulas/updates.js';
import { aptAdapter, aptUpdate, matchesApt, readApt } from '../../packages/apt.js';
import { matchesPackage, readBrew } from '../../packages/brew.js';
import { readMise } from '../../packages/mise.js';
import { packageObservation } from '../../packages/schema.js';
import type { PackageManager, PackageScope } from '../../packages/schema.js';
import { selectionDigest } from '../../packages/selection.js';
import type { CaptureContext, CaptureSource } from '../types.js';

/** The checks and markers the Agent keeps for one manager's items. */
function keptOf(ctx: CaptureContext, manager: PackageManager) {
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
  const reading = await readBrew(
    ctx.executor,
    scope.items,
    ctx.packageCache?.selection === selection ? ctx.packageCache.rows : undefined,
  );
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
  const items = scope.miseRules ?? scope.mise ?? [];
  const selection = selectionDigest(scope, 'mise');
  if (!scope.inventory && !items.length) {
    return { selection, checks, markers, installed: false, writable: false, rows: [], tools: [] };
  }
  const names = [...new Set([...items, ...checks.map((check) => check.item)].map((i) => i.name))];
  const reading = await readMise(
    ctx.executor,
    names,
    items,
    ctx.packageCache?.mise?.selection === selection ? ctx.packageCache.mise : undefined,
  );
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

/**
 * apt's part, on every Node whose apt tools are in `/usr/bin`, read as the managed account. For
 * each absence whose package is installed, it simulates the removal and names what else apt would
 * remove.
 */
async function aptPart(ctx: CaptureContext, scope: PackageScope) {
  const kept = keptOf(ctx, 'apt');
  const checks = kept.checks.flatMap(({ item, ...check }) =>
    item.manager === 'apt' ? [{ ...check, item }] : [],
  );
  const { markers } = kept;
  const items = scope.aptRules ?? scope.apt ?? [];
  const selection = selectionDigest(scope, 'apt');
  const empty = {
    installed: false,
    refreshedAt: null,
    interrupted: false,
    rows: [],
    held: [],
    unfinished: [],
    removals: [],
  };
  if (!scope.inventory && !items.length) {
    return { selection, checks, markers, ...empty };
  }
  const watched = [...items, ...checks.map((check) => check.item)];
  const { native, ...reading } = await readApt(
    ctx.executor,
    scope.inventory ? undefined : (row) => watched.some((item) => matchesApt(row, item)),
    ctx.packageCache?.apt?.selection === selection ? ctx.packageCache.apt : undefined,
  );
  const rows = reading.rows.map((row) => {
    const item = items.find((each) => matchesApt(row, each));
    let update =
      item?.state === 'present' ? aptUpdate(item, row.versions[0], row.candidate) : undefined;
    if (update?.status === 'eligible') {
      const reason = row.held
        ? 'apt-mark hold'
        : reading.interrupted
          ? 'dpkg was interrupted'
          : reading.unfinished.length
            ? 'dpkg has not finished installing a package'
            : undefined;
      update = reason === undefined ? update : { status: 'held', reason };
    }
    return {
      ...row,
      ...(update ? { update } : {}),
      declared: item !== undefined,
      installedByHandspike: checks.some(
        (check) => check.installedByHandspike && matchesApt(row, check.item),
      ),
    };
  });
  const removals = [];
  for (const item of items) {
    const row = reading.rows.find((each) => matchesApt(each, item));
    if (item.state === 'absent' && row !== undefined && native !== null) {
      removals.push({
        name: item.name,
        others: (await aptAdapter.removes(ctx.executor, item.name, native))?.others ?? null,
      });
    }
  }
  return { ...reading, ...(native && { native }), selection, rows, removals, checks, markers };
}

export const packages: CaptureSource = {
  id: 'packages',
  description: 'Installed Homebrew items, mise tools and apt packages, and available updates.',
  appliesTo: () => true,
  async capture(ctx) {
    const scope = ctx.packages;
    if (!scope) {
      throw new Error('No package selection');
    }
    const brew = await brewPart(ctx, scope);
    const mise = await misePart(ctx, scope);
    const apt = await aptPart(ctx, scope);
    const nothing =
      !scope.inventory &&
      !scope.items.length &&
      !scope.mise?.length &&
      !scope.apt?.length &&
      !scope.miseRules?.length &&
      !scope.aptRules?.length;
    const managers = ['brew', 'mise', 'apt'] as const;
    const policy = appliedPolicy(ctx.kept ?? []);
    const updatePolicy = policy && policyDigest(policy);
    if (!updatePolicy && nothing && !managers.some((manager) => keptOf(ctx, manager).any)) {
      return { status: 'absent', summary: 'Package reporting disabled' };
    }
    const data = packageObservation.parse({
      ...brew,
      mise,
      apt,
      ...(updatePolicy && { updatePolicy }),
      ...(ctx.packageNeeds?.length && { needsSudo: ctx.packageNeeds }),
    });
    const parts = [];
    if (ctx.host.os === 'darwin') {
      parts.push(brew.installed ? `${brew.rows.length} Homebrew items` : 'Homebrew absent');
    }
    parts.push(mise.installed ? `${mise.rows.length} mise tools` : 'mise absent');
    if (apt.installed) {
      parts.push(`${apt.rows.length} apt packages`);
    } else if (scope.apt?.length || scope.aptRules?.length) {
      parts.push('apt absent');
    }
    return {
      status: 'captured',
      summary: nothing ? 'Package reporting disabled' : parts.join(', '),
      data,
    };
  },
};
