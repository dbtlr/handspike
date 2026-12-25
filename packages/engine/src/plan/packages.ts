import { isDeepStrictEqual } from 'node:util';

import { InvalidFleetFileError } from '../fleet/repo.js';
import { operation } from '../formula/formula.js';
import { miseEntryHolds, packageFormula } from '../formulas/packages.js';
import { dailySeconds, policyDigest, updateFormula, updatePolicy } from '../formulas/updates.js';
import type { Composed } from '../layers/compose.js';
import { placedIn, scopeFiles } from '../layers/values.js';
import {
  aptSatisfies,
  aptUpdate,
  describeUnfinished,
  matchesApt,
  unfinishedInTheWay,
} from '../packages/apt.js';
import type { AptGuards } from '../packages/apt.js';
import { matchesPackage } from '../packages/brew.js';
import { handspikeMiseFile, miseOverride } from '../packages/mise.js';
import {
  aptItem,
  brewItem,
  canonicalPackageName,
  miseItem,
  networkPackage,
  packageKey,
  packageObservation,
  selectedItems,
} from '../packages/schema.js';
import type {
  AptItem,
  AptPeer,
  BrewItem,
  MiseItem,
  PackageItem,
  PackageObservation,
} from '../packages/schema.js';
import { selectionDigest } from '../packages/selection.js';
import {
  comparisons,
  currentMise,
  debianRelease,
  followsMise,
  miseSatisfies,
  numericRelease,
} from '../packages/versions.js';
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
  } else if (rest.startsWith('apt:')) {
    item = aptItem.parse({ manager: 'apt', name: rest.slice('apt:'.length), state: 'present' });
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
    const update = item.version === 'latest' ? row?.update : undefined;
    const upgrade =
      item.version === 'latest' &&
      (row?.outdated || update?.status === 'unknown' || update?.status === 'held');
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
    } else if (update?.status === 'held' || update?.status === 'unknown') {
      hold = `packages:update:${update.reason}`;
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
    const current = currentMise(item.version, tool?.resolved, row?.versions ?? []);
    const movingPin =
      item.version &&
      numericRelease(item.version) &&
      !followsMise(item.version) &&
      current !== item.version;
    const update = followsMise(item.version) || movingPin ? row?.update : undefined;
    const settled = absent
      ? !check && !ours && !tool?.prunable.length && !tool?.files.length
      : check !== undefined &&
        isDeepStrictEqual(item, check.item) &&
        tool !== undefined &&
        miseEntryHolds(item, tool) &&
        update?.status !== 'eligible' &&
        update?.status !== 'unknown' &&
        !(update === undefined && followsMise(item.version) && row?.outdated);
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
    } else if (
      update?.status === 'unknown' ||
      (update?.status === 'held' &&
        item.version &&
        (!current || !miseSatisfies(item.version, current)))
    ) {
      hold = `packages:update:${update.reason}`;
      detail = update.reason;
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

/** The holds that keep apt work back, each with the operator's next step in `describe.ts`. */
export const aptHolds = {
  /** apt's tools are not in `/usr/bin`, as on a Mac. */
  notPresent: 'packages:apt:not-present',
  /** dpkg reports that an earlier run was interrupted. */
  interrupted: 'packages:apt:interrupted',
  /** apt refuses to plan the removal. */
  removalRefused: 'packages:apt:removal-refused',
  /** `apt-mark hold` keeps the package. */
  held: (name: string) => `packages:apt:hold:${name}`,
  /** Removing the package would remove these too. */
  removes: (others: readonly string[]) => `packages:apt:removes:${others.join(',')}`,
} as const;

/** The hold for apt work while the Agent reports no apt, as one from before apt does. */
export const aptReportHold = 'an Agent that reports apt';

// A bare name and its native spelling identify one package even before installation.
// Until dpkg supplies the architecture, do not grant either spelling permission to change it.
function aptConflicts(items: AptItem[], native: string | undefined) {
  const names = new Set(items.map((item) => item.name));
  const conflicts = new Map<string, string>();
  for (const { name } of items) {
    const [base, arch] = name.split(':');
    if (!base || !arch || !names.has(base) || (native && arch !== native)) {
      continue;
    }
    const reason = native
      ? `declare only one of ${base} and ${name}, which name the same apt package`
      : `waiting for the native apt architecture to distinguish ${base} and ${name}`;
    conflicts.set(base, reason);
    conflicts.set(name, reason);
  }
  return conflicts;
}

function planApt(
  items: AptItem[],
  conflicts: ReadonlyMap<string, string>,
  guards: Required<AptGuards>,
  fixed: ReadonlySet<string>,
  data: PackageObservation | undefined,
  skipped: boolean,
  digest: string,
  discovered: ReadonlyMap<string, string> | undefined,
): Change[] {
  const apt = data?.apt;
  // An Agent from before apt reports no apt: apt stays unobserved, never missing.
  const waiting = skipped || (data !== undefined && apt === undefined);
  const stale = !waiting && apt?.selection !== digest;
  const checks = new Map(apt?.checks.map((check) => [check.item.name, check]));
  const monitored = new Map<string, PackageItem>(apt?.checks.map(({ item }) => [item.name, item]));
  for (const marker of apt?.markers ?? []) {
    const item = markerItem(marker);
    monitored.set(item.name, item);
  }
  const changes: Change[] = [];
  for (const item of items) {
    const check = checks.get(item.name);
    monitored.delete(item.name);
    const op = operation(packageFormula, guarded(item, guards, fixed));
    const conflict = conflicts.get(item.name);
    if (conflict) {
      changes.push({
        provider: 'packages',
        item: item.name,
        action: 'update',
        detail: conflict,
        op,
        hold: `packages:update:${conflict}`,
      });
      continue;
    }
    const row = apt?.rows.find((each) => matchesApt(each, item));
    const held = apt?.held.find((each) => matchesApt(each, item));
    const absent = item.state === 'absent';
    const installed = row?.versions[0];
    const pinned =
      item.version && debianRelease(item.version) && installed && aptSatisfies(item, installed);
    const update =
      item.version && row && !pinned ? aptUpdate(item, installed, row.candidate) : undefined;
    // Legacy latest rows have only an outdated flag. An empty index can be refreshed on apply.
    const write = absent
      ? Boolean(row)
      : !row ||
        apt?.unfinished?.some((each) => matchesApt(each, item)) ||
        (update !== undefined &&
          update.status !== 'current' &&
          !(item.version === 'latest' && !row.candidate && row.outdated === false));
    const settled = absent
      ? !row && !check
      : !write && check !== undefined && isDeepStrictEqual(item, check.item);
    if (!waiting && !stale && !apt?.markers.includes(op.id) && !discovered?.has(op.id) && settled) {
      continue;
    }
    const blocked = write ? unfinishedInTheWay(item, apt?.unfinished) : [];
    const others = apt?.removals.find((removal) => removal.name === item.name)?.others;
    let hold;
    let detail = packageFormula.describe(item);
    if (waiting) {
      hold = aptReportHold;
      detail = 'waiting for an Agent that reports apt';
    } else if (stale) {
      hold = 'a current package capture';
      detail = 'waiting for a current package capture';
    } else if (!apt?.installed) {
      hold = aptHolds.notPresent;
    } else if (write && apt.interrupted) {
      hold = aptHolds.interrupted;
    } else if (blocked.length > 0) {
      hold = `packages:update:${describeUnfinished(blocked)}`;
    } else if (write && held) {
      hold = aptHolds.held(held.name);
    } else if (
      update?.status === 'held' ||
      (update?.status === 'unknown' && apt.refreshedAt && row?.outdated === undefined)
    ) {
      hold = `packages:update:${update.reason}`;
      detail = `${item.name} ${installed} held, ${update.reason}`;
    } else if (absent && others === null) {
      hold = aptHolds.removalRefused;
    } else if (absent && others?.length) {
      hold = aptHolds.removes(others);
      detail = `removing ${item.name} would also remove ${others.join(', ')}`;
    }
    changes.push({
      provider: 'packages',
      item: item.name,
      action: absent ? 'remove' : row ? 'update' : 'install',
      detail,
      op,
      ...(hold ? { hold } : {}),
      ...(write || waiting || stale ? {} : { recordsOnly: true }),
    });
  }
  return [...changes, ...[...monitored.values()].map(retirement)];
}

/** The item with what the other declared packages allow its change to do. */
function guarded(item: AptItem, guards: AptGuards, fixed: ReadonlySet<string> = new Set()) {
  const aptPins = guards.aptPins?.filter((name) => name !== item.name);
  const aptPeers = guards.aptPeers?.filter(({ name }) => name !== item.name);
  // apt can install or move a package to keep what depends on the one it removes. Only the packages
  // in `fixed` stop that: a declared range or pin never stops a removal.
  const kept = [...fixed]
    .filter((name) => name !== item.name)
    .map((name) => ({ name }))
    .toSorted(byName);
  return item.state === 'present'
    ? { ...item, ...(aptPins?.length && { aptPins }), ...(aptPeers?.length && { aptPeers }) }
    : { ...item, ...(kept.length > 0 && { aptPeers: kept }) };
}

const byName = (a: AptPeer, b: AptPeer) => (a.name < b.name ? -1 : 1);

/**
 * What an operator's apply of one package may do to the others: their ranges bind, not opt-ins.
 * Those in `fixed` never move with another. One that changes the network has the proof only in its
 * own operation, and one that waits for a stage of a procedure moves only when that releases it.
 */
const appliedPeers = (items: readonly AptItem[], fixed: ReadonlySet<string>) =>
  items
    .flatMap(({ name, version }): AptPeer[] => {
      if (fixed.has(name)) {
        return [{ name }];
      }
      return version && version !== 'latest' ? [{ name, within: version }] : [];
    })
    .toSorted(byName);

/** What an automatic upgrade may do to each package: only what its own opt-in allows. */
const automaticPeers = (items: readonly AptItem[], optedIn: ReadonlySet<string>) =>
  items
    .map(({ name, version }): AptPeer =>
      version && optedIn.has(name) ? { name, within: version } : { name },
    )
    .toSorted(byName);

/** The files of the Fleet configuration that declare `items`, and each recipe's place in its file. */
export function packagePlaces(
  { origins, packages }: Pick<Composed, 'origins' | 'packages'>,
  items: readonly PackageItem[],
): string {
  const places = items
    .map(packageKey)
    .flatMap((key) => [
      ...origins
        .filter(({ path }) => path.length === 2 && path[0] === 'packages' && path[1] === key)
        .flatMap(({ scopes }) => scopes.map((scope) => scopeFiles([scope], 'packages.yaml'))),
      ...(packages?.sources.get(key)?.placements ?? []).map(
        (placement) => `recipes.yaml: ${placedIn(placement)}`,
      ),
    ]);
  return [...new Set(places)].join(' and ');
}

export const packagesPlanner: Planner = {
  provider: 'packages',
  async plan(composed, observations, _home, _run, discovered, _holds, waitsForStage) {
    const { packages, host } = composed;
    const items = selectedItems(packages);
    const brew = items.filter((item) => item.manager === 'brew');
    const mise = items.filter((item) => item.manager === 'mise');
    const apt = items.filter((item) => item.manager === 'apt');
    const raw = observed<unknown>(observations, 'packages');
    const data = raw === undefined ? undefined : packageObservation.parse(raw);
    const changes: Change[] = [];
    const conflicts = aptConflicts(apt, data?.apt?.native);
    const pins = apt
      .filter(
        ({ version }) =>
          version &&
          (debianRelease(version) ||
            comparisons(version, debianRelease)?.some((term) => term.op === '=')),
      )
      .map((item) => item.name)
      .toSorted();
    const unpinned = apt.filter(({ name }) => !pins.includes(name));
    const optedIn =
      packages?.items.filter(
        (item) => item.autoUpdate && !(item.manager === 'apt' && conflicts.has(item.name)),
      ) ?? [];
    const optedInApt = new Set(
      optedIn.flatMap((item) => (item.manager === 'apt' ? [item.name] : [])),
    );
    const onNetwork = new Set(
      (packages?.items ?? []).flatMap((item) =>
        item.manager === 'apt' && (item.changesNetwork === true || networkPackage(item))
          ? [item.name]
          : [],
      ),
    );
    const staged = new Set(
      apt
        .filter((item) => waitsForStage?.(operation(packageFormula, item)))
        .map(({ name }) => name),
    );
    const fixed = onNetwork.union(staged);
    const policy = updatePolicy.parse({
      intervalSeconds: host.packageUpdateInterval ?? dailySeconds,
      itemFormulaVersion: packageFormula.version,
      items: optedIn.map(({ changesNetwork: _network, ...item }) =>
        item.manager === 'apt' ? guarded(item, { aptPins: pins }) : item,
      ),
      aptElevation: optedInApt.size ? (packages?.aptElevation ?? 'sudo') : 'sudo',
      ...(optedInApt.size && { aptPeers: automaticPeers(unpinned, optedInApt) }),
    });
    if (policyDigest(policy) !== data?.updatePolicy) {
      changes.push({
        provider: 'packages',
        action: 'update',
        item: 'package update policy',
        detail: updateFormula.describe(policy),
        op: { ...operation(updateFormula, policy), attended: true },
      });
    }
    if (host.os === 'darwin') {
      const stale = data?.selection !== selectionDigest(packages, 'brew');
      changes.push(...planBrew(brew, data, stale, discovered));
    } else if (brew.length) {
      throw new InvalidFleetFileError(packagePlaces(composed, brew), [
        `Homebrew packages require a macOS Node, not ${host.os}: ${brew.map(packageKey).join(', ')}. Declare ${brew.length === 1 ? 'it' : 'them'} where only Macs get ${brew.length === 1 ? 'it' : 'them'}, such as in layers/os-darwin`,
      ]);
    }
    const skipped = observations.get('packages')?.status === 'skipped';
    changes.push(...planMise(mise, data, skipped, selectionDigest(packages, 'mise'), discovered));
    changes.push(
      ...planApt(
        apt,
        conflicts,
        { aptPins: pins, aptPeers: appliedPeers(unpinned, fixed) },
        fixed,
        data,
        skipped,
        selectionDigest(packages, 'apt'),
        discovered,
      ),
    );
    return changes;
  },
};
