import { z } from 'zod';

import type { KeptThing } from '../formula/drift.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import {
  aptAdapter,
  aptSatisfies,
  aptUpdate,
  canonicalAptName,
  describeUnfinished,
  matchesApt,
  removalRefusal,
  unfinishedInTheWay,
  unfinishedPackages,
} from '../packages/apt.js';
import type { AptPackage } from '../packages/apt.js';
import { brewAdapter, brewOffer, matchesPackage, namesake } from '../packages/brew.js';
import type { BrewInstall, BrewRow } from '../packages/brew.js';
import { handspikeMiseFile, miseAdapter, miseOverride } from '../packages/mise.js';
import type { MiseConfigured, MiseInstall } from '../packages/mise.js';
import { aptOperation, networkPackage, packageItem, packageKey } from '../packages/schema.js';
import type {
  AptItem,
  AptOperation,
  AptUnfinished,
  BrewItem,
  MiseItem,
  PackageItem,
  PackageUpdate,
} from '../packages/schema.js';
import {
  compareNumeric,
  currentMise,
  debianRelease,
  followsMise,
  miseSatisfies,
  numericRelease,
  shortMise,
} from '../packages/versions.js';

/** A withdrawn declaration: its check retires and the item stays as it is. */
const retireInputs = z.strictObject({ retire: z.literal(true), item: packageItem });
const packageInputs = z.union([packageItem, aptOperation, retireInputs]);
export type PackageInputs = z.infer<typeof packageInputs>;

type BrewFound = {
  /** Null when Homebrew is not installed in a known tree. */
  install: BrewInstall | null;
  /** The installed row that is exactly the declared item, or null. */
  row: BrewRow | null;
  installedByHandspike: boolean;
};

/** What mise says about one tool: its installed versions, its configuration, and its updates. */
export type MiseToolState = MiseConfigured & {
  versions: string[];
  /** Installed versions `mise prune` would remove; read only for an absence. */
  prunable: string[];
  /** The approved release, if this run needs to install or select it. */
  target?: string;
};

type MiseFound = {
  /** Null when no mise is in a known folder. */
  install: MiseInstall | null;
  mise: MiseToolState;
  installedByHandspike: boolean;
};

/** What apt says about one declared package, read as the managed account. */
export type AptPackageState = {
  /** The installed package the item names, or null. */
  row: AptPackage | null;
  /** The name of the package the item names when `apt-mark hold` keeps it, installed or not. */
  held: string | null;
  update?: PackageUpdate;
  candidate?: string;
  /** dpkg reports that an earlier run was interrupted. */
  interrupted: boolean;
  /** Every package on the Node that dpkg has not finished installing. */
  unfinished: AptUnfinished[];
  /** The Node's native architecture. */
  native: string;
};

type AptFound = {
  /** Null when apt's tools are not in `/usr/bin`. */
  apt: AptPackageState | null;
  installedByHandspike: boolean;
};

export type PackageFound = { retire: true } | BrewFound | MiseFound | AptFound;

/** The recorded form: the declaration, the versions it reached, and whether handspike installed it. */
const packageRecorded = z.strictObject({
  item: packageItem,
  versions: z.array(z.string()),
  installedByHandspike: z.boolean(),
});
type PackageRecorded = z.infer<typeof packageRecorded>;

/** What `apply` hands its verification after a verified install command. */
const targetWritten = z.object({ target: z.string() });
const installWritten = z.object({ installed: z.literal(true) });

const name = 'packages.item';
const version = 2;

const label = (item: PackageItem) =>
  item.manager === 'brew' ? `brew ${item.kind} ${item.name}` : `${item.manager} ${item.name}`;

const unknown = (item: PackageItem, reason: string): Probed<never> => ({
  known: false,
  reason,
  findings: {
    manager: item.manager,
    ...(item.manager === 'brew' ? { kind: item.kind } : {}),
    name: item.name,
  },
});

const messageOf = (error: unknown, manager = 'Homebrew') =>
  error instanceof Error ? error.message : `${manager} could not be read`;

/**
 * Where Homebrew is and what it has installed, read locally and offline, shared by every probe of
 * a run or drift pass. A failure rejects; it never reads as nothing installed.
 */
export async function observe(ctx: FormulaContext, item?: BrewItem) {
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
export function outdated(ctx: FormulaContext, install: BrewInstall, item: BrewItem, row: BrewRow) {
  const greedy = item.kind === 'cask' && item.greedy;
  return greedy
    ? ctx.memo(`packages:brew:outdated:greedy:${row.name}`, () =>
        brewAdapter.outdated(ctx.executor, install, [row.name]),
      )
    : ctx.memo('packages:brew:outdated', () => brewAdapter.outdated(ctx.executor, install));
}

/** True when the item's declaration asks for a change to what was found. */
function needsChange(item: BrewItem, row: BrewRow | null) {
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
export function installedByHandspike(ctx: FormulaContext, item: PackageItem, installed: boolean) {
  if (!installed) {
    return false;
  }
  if (installWritten.safeParse(ctx.written).success) {
    return true;
  }
  const prior = ctx.previous?.get(`${name}:${packageKey(item)}`);
  return prior !== undefined && keptPackage(prior)?.installedByHandspike === true;
}

async function probeBrew(ctx: FormulaContext, item: BrewItem): Promise<Probed<PackageFound>> {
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
      row = brewOffer(row, await outdated(ctx, install, item, row), item);
      if (row.update?.status === 'held') {
        return unknown(item, row.update.reason);
      }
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
    found: {
      install,
      row,
      installedByHandspike: installedByHandspike(ctx, item, row !== null),
    },
  };
}

/** What `handspike.toml` asks for a tool: an omitted version and `latest` both write `latest`. */
export const miseRequest = (item: MiseItem) => item.version ?? 'latest';

/** The tool's entry in `handspike.toml` is the one mise resolves, as declared, and it is met. */
export function miseEntryHolds(item: MiseItem, tool: MiseConfigured) {
  if (tool.source !== handspikeMiseFile || !tool.met || !tool.requested) {
    return false;
  }
  const selector = miseRequest(item);
  if (
    !item.version ||
    (selector === 'latest' && tool.requested === 'latest') ||
    (!numericRelease(selector) && !followsMise(selector))
  ) {
    return tool.requested === selector;
  }
  if (!tool.resolved) {
    return shortMise(selector) && tool.requested === selector;
  }
  return (
    miseSatisfies(selector, tool.resolved) &&
    (tool.requested === selector || tool.requested === tool.resolved)
  );
}

/** True when the declaration asks for a change to what mise reports. */
function miseNeedsChange(item: MiseItem, tool: MiseToolState) {
  if (item.state === 'absent') {
    return tool.files.includes(handspikeMiseFile) || tool.prunable.length > 0;
  }
  return (
    !miseEntryHolds(item, tool) || (tool.target !== undefined && tool.resolved !== tool.target)
  );
}

const noTool: MiseConfigured = { files: [], source: null, requested: null, met: false };

/**
 * Where mise is, its installed versions, and its global configuration, read offline from the
 * root folder and shared by every probe of a run or drift pass.
 */
export async function observeMise(ctx: FormulaContext, item: MiseItem, absent: boolean) {
  const install = await ctx.memo('packages:mise:locate', () => miseAdapter.locate(ctx.executor));
  if (install === null) {
    return { install, mise: { ...noTool, versions: [], prunable: [] } };
  }
  const installed = await ctx.memo('packages:mise:installed', () =>
    miseAdapter.installed(ctx.executor, install),
  );
  const configured = await ctx.memo('packages:mise:configured', () =>
    miseAdapter.configured(ctx.executor, install),
  );
  const prunable = absent
    ? await ctx.memo('packages:mise:prunable', () => miseAdapter.prunable(ctx.executor, install))
    : new Map<string, string[]>();
  return {
    install,
    mise: {
      ...(configured.get(item.name) ?? noTool),
      versions: installed.get(item.name) ?? [],
      prunable: prunable.get(item.name) ?? [],
    },
  };
}

async function probeMise(ctx: FormulaContext, item: MiseItem): Promise<Probed<PackageFound>> {
  const absent = item.state === 'absent';
  let seen;
  try {
    seen = await observeMise(ctx, item, absent);
  } catch (error) {
    return unknown(item, messageOf(error, 'mise'));
  }
  const { install, mise }: { install: MiseInstall | null; mise: MiseToolState } = seen;
  if (install === null) {
    return absent
      ? { known: true, found: { install, mise, installedByHandspike: false } }
      : unknown(
          item,
          'mise is not installed in a known folder; prepare it with the setup recipe, then plan again',
        );
  }
  const other = absent
    ? mise.files.find((file) => file !== handspikeMiseFile)
    : (miseOverride(mise) ?? undefined);
  if (other !== undefined) {
    return unknown(
      item,
      `${other} asks for ${item.name} and Handspike leaves it alone; change that file, then plan again`,
    );
  }
  const written = targetWritten.safeParse(ctx.written);
  const current = currentMise(item.version, mise.resolved, mise.versions);
  if (written.success) {
    if (mise.resolved !== written.data.target || !mise.versions.includes(written.data.target)) {
      return unknown(item, `mise did not activate ${written.data.target}`);
    }
  } else if (
    item.version &&
    numericRelease(item.version) &&
    !followsMise(item.version) &&
    current === item.version
  ) {
    // A satisfied pin needs no network reading, including on adoption.
    mise.target = current;
  } else if (item.version && (followsMise(item.version) || numericRelease(item.version))) {
    const { update } = await miseAdapter.offer(ctx.executor, install, item, current);
    if (update.status === 'unknown') {
      return unknown(item, update.reason);
    }
    if (update.status === 'eligible' && update.target) {
      mise.target = update.target;
    } else if (current && miseSatisfies(item.version, current)) {
      mise.target = current;
    } else {
      return unknown(item, update.status === 'held' ? update.reason : 'no eligible mise release');
    }
  }
  if (miseNeedsChange(item, mise) && !install.writable) {
    return unknown(
      item,
      "the managed account cannot write mise's folders; grant it write access, then plan again",
    );
  }
  return {
    known: true,
    found: {
      install,
      mise,
      installedByHandspike: installedByHandspike(ctx, item, mise.versions.length > 0),
    },
  };
}

async function canRestoreSelector(
  ctx: FormulaContext,
  install: MiseInstall,
  item: MiseItem,
  target: string,
) {
  const selector = item.version;
  if (!selector || !numericRelease(target) || (selector !== 'latest' && !shortMise(selector))) {
    return false;
  }
  // Another project may have installed a matching release while mise fetched the target.
  const installed = (await miseAdapter.installed(ctx.executor, install)).get(item.name);
  if (!installed?.includes(target)) {
    return false;
  }
  return installed.every(
    (release) =>
      numericRelease(release) &&
      release !== selector &&
      (!miseSatisfies(selector, release) || compareNumeric(release, target) <= 0),
  );
}

async function applyMise(ctx: FormulaContext, item: MiseItem, found: MiseFound) {
  const { install, mise } = found;
  if (install === null) {
    return { ok: false, detail: 'nothing to change' };
  }
  if (item.state === 'absent') {
    const steps = [];
    if (mise.files.includes(handspikeMiseFile)) {
      const unused = await miseAdapter.unuse(ctx.executor, install, item);
      if (!unused.ok) {
        return unused;
      }
      steps.push(unused.detail);
    }
    const pruned = await miseAdapter.prune(ctx.executor, install, item);
    return { ok: pruned.ok, detail: [...steps, pruned.detail].join('; ') };
  }
  const fresh = mise.versions.length === 0;
  const before = await handspikeEntries(ctx, install);
  const { target } = mise;
  let used = target
    ? await miseAdapter.use(ctx.executor, install, { ...item, version: target }, false, true)
    : await miseAdapter.use(ctx.executor, install, item, !item.version && !fresh);
  if (!used.ok) {
    return used;
  }
  // mise writes a registry alias, such as `nodejs`, under the tool's own name, `node`. Such an entry
  // could never match the declaration, so it is removed again, keeping what was installed.
  const after = await handspikeEntries(ctx, install);
  if (!after.has(item.name)) {
    const added = [...after].filter((tool) => !before.has(tool));
    for (const tool of added) {
      await miseAdapter.unuse(ctx.executor, install, { ...item, name: tool, state: 'absent' });
    }
    const listed = added.length > 0 ? added.join(', ') : 'another name';
    return { ok: false, detail: `mise lists ${item.name} as ${listed}; declare ${listed}` };
  }
  // An installed literal 1.7 shadows 1.7.1 for jq@1.7. A project may also
  // have installed a release too young for the global request. Only restore
  // the shorthand offline when neither can displace the approved target.
  if (target && (await canRestoreSelector(ctx, install, item, target))) {
    used = await miseAdapter.use(
      ctx.executor,
      install,
      item.version === 'latest' ? { ...item, version: undefined } : item,
      true,
    );
    if (!used.ok) {
      return used;
    }
  }
  return { ...used, written: new Map([[0, { installed: fresh, target }]]) };
}

/** The tools `handspike.toml` asks for, read offline. */
async function handspikeEntries(ctx: FormulaContext, install: MiseInstall) {
  const configured = await miseAdapter.configured(ctx.executor, install);
  return new Set(
    [...configured].filter(([, tool]) => tool.files.includes(handspikeMiseFile)).map(([n]) => n),
  );
}

/**
 * Where apt is and what dpkg lists, read as the managed account and shared by every probe of a run
 * or drift pass, with the item's update status when `updates` asks for it. Null without apt.
 */
export async function observeApt(
  ctx: FormulaContext,
  item: AptItem,
  updates: boolean,
): Promise<AptPackageState | null> {
  const inspected = await ctx.memo('packages:apt:inspect', () => aptAdapter.inspect(ctx.executor));
  if (!inspected.present) {
    return null;
  }
  const { native, packages, held } = await ctx.memo('packages:apt:packages', () =>
    aptAdapter.packages(ctx.executor),
  );
  const row = packages.find((each) => matchesApt(each, item)) ?? null;
  const hold = held.find((each) => matchesApt(each, item))?.name ?? null;
  let update: PackageUpdate | undefined;
  let candidate: string | undefined;
  if (
    updates &&
    row &&
    item.version &&
    !(debianRelease(item.version) && aptSatisfies(item, row.version))
  ) {
    candidate =
      inspected.refreshedAt === null
        ? undefined
        : (await aptAdapter.candidates(ctx.executor, [row])).get(row.name);
    update = aptUpdate(item, row.version, candidate);
  }
  return {
    row,
    held: hold,
    ...(update ? { update } : {}),
    ...(candidate && { candidate }),
    interrupted: inspected.interrupted,
    unfinished: unfinishedPackages(packages),
    native,
  };
}

/** True when the declaration asks for a change to what dpkg lists. An unknown update is one. */
function aptNeedsChange(item: AptItem, apt: AptPackageState) {
  if (item.state === 'absent') {
    return apt.row !== null;
  }
  return (
    apt.row === null ||
    apt.row.state !== 'installed' ||
    !aptSatisfies(item, apt.row.version) ||
    (apt.update !== undefined && apt.update.status !== 'current')
  );
}

async function probeApt(ctx: FormulaContext, item: AptItem): Promise<Probed<PackageFound>> {
  let apt;
  try {
    const written = targetWritten.safeParse(ctx.written);
    apt = await observeApt(ctx, item, item.state === 'present' && !written.success);
    const blocked =
      apt !== null && !apt.interrupted && aptNeedsChange(item, apt)
        ? unfinishedInTheWay(item, apt.unfinished)
        : [];
    if (blocked.length > 0) {
      return unknown(item, describeUnfinished(blocked));
    }
    if (written.success && apt?.row?.version !== written.data.target) {
      return unknown(item, `apt did not install ${written.data.target}`);
    }
    if (apt?.update?.status === 'held') {
      return unknown(item, apt.update.reason);
    }
  } catch (error) {
    return unknown(item, messageOf(error, 'apt'));
  }
  if (apt === null) {
    return item.state === 'absent'
      ? { known: true, found: { apt, installedByHandspike: false } }
      : unknown(
          item,
          'apt is not present: Handspike uses apt-get, apt-mark, apt-cache and dpkg-query from /usr/bin and never installs apt',
        );
  }
  if (aptNeedsChange(item, apt) && apt.interrupted) {
    return unknown(
      item,
      'dpkg reports that an earlier run was interrupted; run sudo dpkg --configure -a on the Node, then plan again',
    );
  }
  if (aptNeedsChange(item, apt) && apt.held !== null) {
    return unknown(
      item,
      `${apt.held} is held by apt-mark hold, and Handspike never changes a hold; run sudo apt-mark unhold ${apt.held} to release it, then plan again`,
    );
  }
  return {
    known: true,
    found: { apt, installedByHandspike: installedByHandspike(ctx, item, apt.row !== null) },
  };
}

export function refreshApt(ctx: FormulaContext) {
  return ctx.once('packages:apt:refresh', () => aptAdapter.refresh(ctx.executor));
}

/**
 * Removes the package when apt would remove nothing else, or refreshes the index once for the run
 * and installs or upgrades it, never letting apt remove another package.
 */
async function applyApt(ctx: FormulaContext, item: AptOperation, found: AptFound) {
  const { apt } = found;
  if (apt === null) {
    return { ok: false, detail: 'nothing to change' };
  }
  if (item.state === 'absent') {
    // Another program can leave a package unfinished after the probe.
    const blocked = unfinishedInTheWay(
      item,
      unfinishedPackages((await aptAdapter.packages(ctx.executor)).packages),
    );
    if (blocked.length > 0) {
      return { ok: false, detail: describeUnfinished(blocked) };
    }
    const removal = await aptAdapter.removes(ctx.executor, item.name, apt.native);
    if (removal === null) {
      return {
        ok: false,
        detail: `apt-get -s remove ${item.name} refused the removal, so nothing was removed`,
      };
    }
    if (removal.others.length > 0) {
      return {
        ok: false,
        detail: `apt would also remove ${removal.others.join(', ')}, so nothing was removed`,
      };
    }
    const refused = removalRefusal(item.aptPeers ?? [], removal.moves, apt.native);
    if (refused !== undefined) {
      return { ok: false, detail: `apt cannot remove ${item.name}: it would also ${refused}` };
    }
    return aptAdapter.remove(ctx.executor, item.name);
  }
  const refreshed = await refreshApt(ctx);
  if (!refreshed.ok) {
    return refreshed;
  }
  // Ignore pre-refresh memos. The version in the command closes the gap after this lookup.
  const { packages, held, native } = await aptAdapter.packages(ctx.executor);
  const blocked = unfinishedInTheWay(item, unfinishedPackages(packages));
  if (blocked.length > 0) {
    return { ok: false, detail: describeUnfinished(blocked) };
  }
  if (!item.version) {
    const installed = await aptAdapter.install(ctx.executor, item.name, item);
    return installed.ok
      ? { ...installed, written: new Map([[0, { installed: true }]]) }
      : installed;
  }
  const row = packages.find((each) => matchesApt(each, item));
  if (held.some((each) => matchesApt(each, item))) {
    return { ok: false, detail: `${item.name} is held by apt-mark hold` };
  }
  if (apt.row && !row) {
    return { ok: false, detail: `${item.name} disappeared during refresh` };
  }
  const key = canonicalAptName(item.name, native);
  const candidates = await aptAdapter.candidates(ctx.executor, [
    { name: key, version: row?.version ?? null },
  ]);
  const update = aptUpdate(item, row?.version, candidates.get(key));
  if (update.status === 'current') {
    return {
      ok: true,
      detail: 'already current after refresh',
      written: new Map([[0, { target: row?.version }]]),
    };
  }
  if (update.status !== 'eligible') {
    return { ok: false, detail: update.reason };
  }
  const target = update.target;
  if (!target) {
    return { ok: false, detail: 'apt candidate unknown' };
  }
  const argument = `${item.name}=${target}`;
  const result = row
    ? await aptAdapter.upgrade(ctx.executor, argument, item)
    : await aptAdapter.install(ctx.executor, argument, item);
  return result.ok ? { ...result, written: new Map([[0, { installed: !row, target }]]) } : result;
}

async function applyBrew(ctx: FormulaContext, item: BrewItem, found: BrewFound) {
  const { install, row } = found;
  if (install === null) {
    return { ok: false, detail: 'nothing to change' };
  }
  if (item.state === 'absent') {
    return brewAdapter.remove(ctx.executor, install, item, row ?? undefined);
  }
  if (row !== null) {
    return brewAdapter.upgrade(ctx.executor, install, item, row);
  }
  const installed = await brewAdapter.install(ctx.executor, install, item);
  return installed.ok ? { ...installed, written: new Map([[0, { installed: true }]]) } : installed;
}

const isMise = (found: PackageFound): found is MiseFound => 'mise' in found;
const isApt = (found: PackageFound): found is AptFound => 'apt' in found;
const isBrew = (found: PackageFound): found is BrewFound => 'row' in found;

/**
 * One declared package (docs/packages.md). Without a version, a missing item is
 * installed and an installed one is left at its version. Ranges and `latest` advance to
 * an eligible release. `absent` removes the item. A retired declaration completes without
 * reading or changing anything. Every change acts on the one named item, and is held when the
 * managed account cannot write to the manager.
 *
 * For Homebrew, `latest` upgrades greedily only for a cask that opts in. For mise, the item is
 * met when its entry in `handspike.toml` is the one mise resolves, as declared, and resolves to
 * an installed version; a pin never upgrades. An absence removes the entry and prunes what no
 * configuration mise tracks still needs. A tool another global mise file asks for is held.
 *
 * For apt, every change runs apt-get through sudo, never letting apt remove another package; a run
 * refreshes the index once, before its first install or upgrade. After refresh the preferred
 * candidate must still meet the range. An absence removes the package alone, keeping its configuration files, and fails when
 * apt would remove anything else. A held package, an interrupted dpkg, or a package that dpkg has
 * not finished installing, holds a change.
 */
export const packageFormula: Formula<PackageInputs, PackageFound> = {
  name,
  version,
  privilege: 'user',
  inputs: packageInputs,
  changesNetwork: (inputs) => !('retire' in inputs) && networkPackage(inputs),
  subject: (inputs) => packageKey('retire' in inputs ? inputs.item : inputs),
  describe(inputs) {
    if ('retire' in inputs) {
      return `retire the check of ${label(inputs.item)}`;
    }
    if (inputs.state === 'absent') {
      return `remove ${label(inputs)}`;
    }
    if (inputs.manager !== 'brew' && inputs.version !== undefined && inputs.version !== 'latest') {
      return `install ${label(inputs)} at ${inputs.version}`;
    }
    return `${inputs.version === 'latest' ? 'install or upgrade' : 'install'} ${label(inputs)}`;
  },
  probe(ctx, inputs) {
    if ('retire' in inputs) {
      return Promise.resolve({ known: true, found: { retire: true } });
    }
    if (inputs.manager === 'apt') {
      return probeApt(ctx, inputs);
    }
    return inputs.manager === 'mise' ? probeMise(ctx, inputs) : probeBrew(ctx, inputs);
  },
  check(inputs, found) {
    if ('retire' in inputs || 'retire' in found) {
      return true;
    }
    if (inputs.manager === 'mise') {
      return isMise(found) && !miseNeedsChange(inputs, found.mise);
    }
    if (inputs.manager === 'apt') {
      return (
        isApt(found) &&
        (found.apt === null ? inputs.state === 'absent' : !aptNeedsChange(inputs, found.apt))
      );
    }
    return isBrew(found) && !needsChange(inputs, found.row);
  },
  apply(ctx, inputs, found) {
    if ('retire' in inputs || 'retire' in found) {
      return Promise.resolve({ ok: false, detail: 'nothing to change' });
    }
    if (inputs.manager === 'mise') {
      return isMise(found)
        ? applyMise(ctx, inputs, found)
        : Promise.resolve({ ok: false, detail: 'nothing to change' });
    }
    if (inputs.manager === 'apt') {
      return isApt(found)
        ? applyApt(ctx, inputs, found)
        : Promise.resolve({ ok: false, detail: 'nothing to change' });
    }
    return isBrew(found)
      ? applyBrew(ctx, inputs, found)
      : Promise.resolve({ ok: false, detail: 'nothing to change' });
  },
  // What was reached is the installed versions, read again locally: a newer release is not drift,
  // and a recheck never asks for one. A removal or a withdrawal retires the record.
  drift: {
    recorded: packageRecorded,
    record(inputs, found) {
      if ('retire' in inputs || 'retire' in found || inputs.state === 'absent') {
        return null;
      }
      if (isMise(found)) {
        return {
          item: inputs,
          versions: found.mise.versions,
          installedByHandspike: found.installedByHandspike,
        };
      }
      if (isApt(found)) {
        const row = found.apt?.row;
        // Other packages constrain this transaction, not the local drift check for this item.
        const item = { ...inputs };
        if ('aptPins' in item) {
          delete item.aptPins;
        }
        if ('aptPeers' in item) {
          delete item.aptPeers;
        }
        return row
          ? {
              item,
              versions: [row.version],
              installedByHandspike: found.installedByHandspike,
            }
          : null;
      }
      if (!isBrew(found) || !found.row) {
        return null;
      }
      return {
        item: inputs,
        versions: found.row.versions,
        installedByHandspike: found.installedByHandspike,
      };
    },
    async probe(ctx, recorded) {
      const { item } = recorded;
      if (item.manager === 'mise') {
        const { install, mise } = await observeMise(ctx, item, false);
        return {
          known: true,
          found: { install, mise, installedByHandspike: recorded.installedByHandspike },
        };
      }
      if (item.manager === 'apt') {
        const apt = await observeApt(ctx, item, false);
        return { known: true, found: { apt, installedByHandspike: recorded.installedByHandspike } };
      }
      const { install, rows } = await observe(ctx);
      const row = rows.find((r) => matchesPackage(r, item)) ?? null;
      return {
        known: true,
        found: { install, row, installedByHandspike: recorded.installedByHandspike },
      };
    },
    // Drift checks only what is installed and active, never the upstream offer.
    holds(recorded, found) {
      const { item } = recorded;
      if (item.manager === 'mise') {
        return isMise(found) && found.install !== null && miseEntryHolds(item, found.mise);
      }
      if (item.manager === 'apt') {
        return (
          isApt(found) &&
          found.apt !== null &&
          found.apt.row !== null &&
          found.apt.row.state === 'installed' &&
          aptSatisfies(item, found.apt.row.version)
        );
      }
      return (
        isBrew(found) &&
        found.row !== null &&
        recorded.versions.every((v) => found.row!.versions.includes(v))
      );
    },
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
