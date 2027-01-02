import { defineChanges } from '@handspike/api/recipe.js';
import type { ChangeContext, Confirmation, Step } from '@handspike/api/recipe.js';
import { z } from 'zod';

import {
  compare,
  input,
  isAbsent,
  naming,
  readCandidates,
  readPackages,
  selectedBy,
  snapshot,
  some,
} from './apt-native.js';
import type { Candidate, Package, Reader } from './apt-native.js';
import {
  obstacle,
  readDeferred,
  readEssential,
  readSiblings,
  simulateChanges,
  unfinishedWork,
} from './apt-simulation.js';
import type { Change } from './apt-simulation.js';
import {
  sources as reviewSources,
  sourcePathProblem,
  sourceState,
  applySource,
  confirmRetirement,
  confirmSource,
  releaseSource,
  retireSource,
} from './apt-sources.js';
import { target, transact } from './apt-transaction.js';
import type { Patience, RunApt } from './apt-transaction.js';

const packageState = z.strictObject({
  adopted: z.boolean(),
  sources: z.array(z.string()),
  version: z.string(),
});
export const state = z.union([packageState, sourceState]);
type Managed = Record<string, z.infer<typeof packageState>>;
export function managedPackages(all: Context['managed']): Managed {
  return Object.fromEntries(
    Object.entries(all).filter((pair): pair is [string, Managed[string]] => 'adopted' in pair[1]),
  );
}
type Context = ChangeContext<z.infer<typeof input>, z.infer<typeof state>>;
type Blocked = { blocked: string; steps?: Step[] };

/** What the recipe lets apt do, as root. Any other change stops the plan. */
const carried = new Set(['install', 'uninstall', 'upgrade']);

type Facts = {
  /** Why a selected package keeps its version, or is not installed. */
  notes: Map<string, string>;
  /** What to ask apt for: a key to install or upgrade, or a key with a final `-` to remove. */
  request: string[];
};

/**
 * What apt offers for an installed package: a newer version, a note why it stays, or neither when it
 * is current. Undefined when the versions cannot be compared.
 */
export async function assess(
  reader: Reader,
  row: Package,
  candidate: Candidate | undefined,
): Promise<{ newer?: string; note?: string } | undefined> {
  if (!candidate?.indexed) {
    return { note: 'Apt has no candidate from an index.' };
  }
  const relation = await compare(reader, candidate.version, row.version!);
  if (relation === 'older') {
    return { note: `Apt prefers the older ${candidate.version}. It stays.` };
  }
  if (relation === 'newer') {
    return row.held
      ? { note: `On hold in dpkg. ${candidate.version} waits.` }
      : { newer: candidate.version };
  }
  return relation && {};
}

/** Ask apt to remove what lost its last selection, unless it is on hold. */
function decideRemovals(
  rows: Map<string, Package>,
  wanted: Map<string, string[]>,
  managed: Managed,
): Facts {
  const notes = new Map<string, string>();
  const request: string[] = [];
  for (const key of Object.keys(managed).toSorted()) {
    const row = rows.get(key)!;
    if (wanted.has(key) || isAbsent(row)) {
      continue;
    }
    if (row.held) {
      notes.set(key, 'On hold in dpkg, so it stays installed and managed.');
    } else {
      request.push(`${key}-`);
    }
  }
  return { notes, request };
}

/** Only uninstall, because a version that apt offers now could come from a source that must go. */
function decideForSources(
  rows: Map<string, Package>,
  wanted: Map<string, string[]>,
  managed: Managed,
  dropped: string[],
): Facts {
  const { notes, request } = decideRemovals(rows, wanted, managed);
  const sources = `${dropped.length > 1 ? 'sources' : 'source'} ${some(dropped)}`;
  for (const key of wanted.keys()) {
    if (quietAction(rows.get(key)!, true, managed[key] !== undefined) === null) {
      notes.set(key, `Any change to it waits for the retirement of the ${sources}.`);
    }
  }
  return { notes, request };
}

/** Decide what to ask apt for. Naming a package overrides its hold and its phasing. */
async function decide(
  reader: Reader,
  native: string,
  rows: Map<string, Package>,
  wanted: Map<string, string[]>,
  managed: Managed,
): Promise<Facts | Blocked> {
  const notes = new Map<string, string>();
  const request: string[] = [];
  const { complete, found } = await readCandidates(reader, [...wanted.keys()], native);
  if (!complete) {
    return { blocked: 'Cannot read the candidate versions.' };
  }
  const unavailable: string[] = [];
  const phased: { key: string; version: string }[] = [];
  for (const key of [...wanted.keys()].toSorted()) {
    const row = rows.get(key)!;
    const candidate = found.get(key);
    if (isAbsent(row)) {
      if (row.held) {
        notes.set(key, 'On hold in dpkg, so it is not installed.');
      } else if (candidate?.indexed) {
        request.push(key);
      } else {
        unavailable.push(key);
      }
      continue;
    }
    // Serial for the same reason as the inventory: many dpkg processes would crowd a small Node.
    // eslint-disable-next-line no-await-in-loop
    const offer = await assess(reader, row, candidate);
    if (!offer) {
      return { blocked: `Cannot compare the versions of ${key}.` };
    }
    if (offer.note) {
      notes.set(key, offer.note);
    } else if (offer.newer) {
      if (candidate!.phased) {
        phased.push({ key, version: offer.newer });
      }
      request.push(key);
    }
  }
  if (unavailable.length) {
    return {
      blocked: `Apt has no candidate from an index for ${some(unavailable)}. Check the names, the sources and the pins.`,
    };
  }
  const waiting = phased.length ? await readDeferred(reader, native) : new Set<string>();
  if (!waiting) {
    return { blocked: 'Cannot read which upgrades apt defers.' };
  }
  for (const { key, version } of phased) {
    if (waiting.has(key)) {
      request.splice(request.indexOf(key), 1);
      notes.set(key, `The upgrade to ${version} is phased and not offered to this machine yet.`);
    }
  }
  const removals = decideRemovals(rows, wanted, managed);
  return {
    notes: new Map([...notes, ...removals.notes]),
    request: [...request, ...removals.request],
  };
}

const lost = ({ adopted, sources }: Managed[string]) =>
  `Last selection lost. Originally ${adopted ? 'adopted' : 'installed'}. Last verified for ${sources.join(', ')}.`;

/** Offer only releases of what would otherwise be removed. This reads nothing but dpkg. */
function handBackSteps(
  rows: Map<string, Package>,
  wanted: Map<string, string[]>,
  managed: Managed,
): Step[] {
  const kept = [...wanted.keys()].toSorted().map((key) => ({
    action: null,
    before: snapshot(rows.get(key)!),
    key,
    reason: `Selected by ${wanted.get(key)!.join(', ')}.`,
  }));
  const released = Object.keys(managed)
    .toSorted()
    .filter((key) => !wanted.has(key))
    .map((key) => {
      const row = rows.get(key)!;
      return {
        action: isAbsent(row) ? 'release' : 'hand-back',
        before: snapshot(row),
        key,
        reason: lost(managed[key]!) + (isAbsent(row) ? ' Already absent.' : ''),
      };
    });
  return [...kept, ...released];
}

/** The step of a package that no change is due for: adopt it, release it or leave it. */
function quietAction(row: Package, selected: boolean, prior: boolean) {
  if (selected) {
    return isAbsent(row) || prior ? null : 'adopt';
  }
  return isAbsent(row) ? 'release' : null;
}

function describe(
  row: Package,
  {
    action,
    note,
    prior,
    sibling,
    sources,
  }: {
    action: string | null;
    note: string | undefined;
    prior: Managed[string] | undefined;
    /** It moves with a selected package of the same source. */
    sibling: boolean;
    sources: string[] | undefined;
  },
) {
  const parts: string[] = [];
  if (sources) {
    parts.push(`Selected by ${sources.join(', ')}.`);
    if (!prior && (action === 'adopt' || action === 'install' || action === 'upgrade')) {
      parts.push('This brings it under management.');
    } else if (prior && isAbsent(row)) {
      parts.push('Missing locally after previous verification.');
    } else if (prior && prior.version !== row.version) {
      parts.push(`Version changed locally from ${prior.version}.`);
    }
  } else if (prior) {
    parts.push(lost(prior));
    if (isAbsent(row)) {
      parts.push('Already absent.');
    }
    if (action === 'install') {
      parts.push('Apt adds it for this plan. Its record is retired.');
    }
  } else if (sibling) {
    parts.push(
      'It is from the same source as a selected package that this plan upgrades. It stays unmanaged.',
    );
  } else {
    parts.push(
      action === 'install'
        ? 'Apt adds it for this plan. It stays unmanaged.'
        : 'No group selects it. Apt changes it for this plan.',
    );
  }
  return [...parts, ...(note ? [note] : [])].join(' ');
}

/** Why apt must not touch this package, or undefined when a review or a task can allow it. */
export function objection(
  key: string,
  { action, essential: guarded }: Change,
  {
    essential,
    outside = 'no group selects',
    row,
    selected,
    sibling,
  }: {
    essential: Set<string>;
    /** What to say of a package that is not selected. */
    outside?: string;
    row?: Package;
    selected: boolean;
    /** Built from the same source as a selected package that moves too. */
    sibling: boolean;
  },
) {
  const what = `${action === 'uninstall' ? 'remove' : action} ${key}`;
  if (row?.held) {
    return `${what}, which is on hold`;
  }
  if ((guarded || essential.has(key)) && (action === 'remove' || action === 'uninstall')) {
    return `${what}, which is essential`;
  }
  if (
    action === 'install' ||
    action === 'uninstall' ||
    (action === 'upgrade' && (selected || sibling))
  ) {
    return undefined;
  }
  return `${what}, which ${selected ? 'a group selects' : outside}`;
}

/** The row of a package that dpkg does not list, which only a new package can be. */
function unlisted(key: string, architecture: string): Package {
  return {
    architecture,
    held: false,
    installed: false,
    key,
    name: key.split(':')[0]!,
    offer: 'not-applicable',
    selected: false,
    status: 'missing',
  };
}

export async function plan(reader: Reader, { groups, handBack, managed: all }: Context) {
  const managed = managedPackages(all);
  const review = handBack ? undefined : await reviewSources(reader, groups, all);
  if (review && 'blocked' in review) {
    return review;
  }
  if (review?.step) {
    return [review.step];
  }
  const names = Object.values(groups).flatMap((group) => group.packages);
  // A managed package that dpkg no longer lists needs a row too.
  const listing = await readPackages(reader, [...names, ...Object.keys(managed)]);
  if (!listing) {
    return { blocked: 'Cannot read the dpkg package database.' };
  }
  const { native, packages } = listing;
  const rows = new Map(packages.map((row) => [row.key, row]));
  const wanted = selectedBy(groups, native);
  if (handBack) {
    return handBackSteps(rows, wanted, managed);
  }

  const problem = review ? unfinishedWork(packages) : await obstacle(reader, packages);
  if (problem) {
    return { blocked: problem };
  }
  const facts = review
    ? decideForSources(rows, wanted, managed, review.dropped)
    : await decide(reader, native, rows, wanted, managed);
  if ('blocked' in facts) {
    return facts;
  }
  const changes = await simulateChanges(reader, native, rows, facts.request);
  if ('blocked' in changes) {
    return changes;
  }
  const essential = await readEssential(reader, native);
  if (!essential) {
    return { blocked: 'Cannot read which packages are essential.' };
  }

  // A plan for dropped sources upgrades nothing, so nothing can move with an upgrade.
  const siblings = review
    ? new Set<string>()
    : await readSiblings(reader, native, changes, (key) => wanted.has(key));
  const own = [
    ...[...wanted.keys()].toSorted(),
    ...Object.keys(managed)
      .toSorted()
      .filter((key) => !wanted.has(key)),
  ];
  const others = [...changes.keys()].filter((key) => !own.includes(key)).toSorted();
  const objections: string[] = [];
  const steps: Step[] = [];
  for (const key of [...own, ...others]) {
    const prior = managed[key];
    const sources = wanted.get(key);
    const change = changes.get(key);
    const row = rows.get(key) ?? unlisted(key, change?.after?.architecture ?? native);
    const action = change?.action ?? quietAction(row, sources !== undefined, prior !== undefined);
    const objected =
      change &&
      objection(key, change, {
        essential,
        row,
        selected: sources !== undefined,
        sibling: siblings.has(key),
      });
    if (objected) {
      objections.push(objected);
    } else if (review && change && change.action !== 'uninstall') {
      objections.push(`${change.action} ${key}`);
    }
    const note = change ? undefined : facts.notes.get(key);
    const step: Step = {
      action,
      before: snapshot(row),
      key,
      reason: describe(row, { action, note, prior, sibling: siblings.has(key), sources }),
    };
    if (change) {
      step.proposed = change.after;
      if (carried.has(change.action)) {
        step.privileged = true;
      }
    }
    steps.push(step);
  }
  if (!objections.length) {
    return steps;
  }
  if (!review) {
    return { blocked: `Apt would ${some(objections, '; ')}.`, steps };
  }
  const waiting = `This plan may only uninstall, because the source ${some(review.dropped, '', 1)} waits to be retired.`;
  const wayOut = 'Hand back the package whose uninstall causes it.';
  return {
    blocked: naming(
      objections,
      `change ${objections.length} packages in a way that it must not`,
      (list) => `Apt would ${list}. ${waiting} ${wayOut}`,
      '; ',
    ),
    steps,
  };
}

/**
 * The lost steps whose package is now as its step proposed. An adoption or a release proposes
 * nothing on the machine, so the planner decides those again.
 */
async function confirm(reader: Reader, steps: Step[], { groups, managed: all }: Context) {
  const managed = managedPackages(all);
  const [first] = steps;
  if (first?.key.startsWith('source/')) {
    if (first.action === 'retire') {
      return confirmRetirement(reader, first);
    }
    // The release of a source changes nothing on the Node, so nothing there can confirm it.
    return first.action === 'source' ? confirmSource(reader, first) : [];
  }
  const keys = steps.map((step) => step.key);
  const listing = await readPackages(reader, keys);
  if (!listing) {
    return [];
  }
  const rows = new Map(listing.packages.map((row) => [row.key, row]));
  const wanted = selectedBy(groups, listing.native);
  return steps.flatMap(({ key, proposed }): Confirmation<z.infer<typeof state>>[] => {
    const row = rows.get(key);
    if (proposed === undefined || !row) {
      return [];
    }
    if (proposed === null) {
      return isAbsent(row) ? [{ after: snapshot(row), key, state: null }] : [];
    }
    const { architecture, installed, version } = row;
    const { data } = target.safeParse(proposed);
    if (!installed || !data || data.version !== version || data.architecture !== architecture) {
      return [];
    }
    const sources = wanted.get(key);
    // Nobody knows what installed it, so a package without a record counts as adopted.
    const adopted = managed[key]?.adopted ?? true;
    return [
      {
        after: snapshot(row),
        key,
        state: sources ? { adopted, sources, version: data.version } : null,
      },
    ];
  });
}

/** Preview changes, and carry them out exactly as they were reviewed. */
export function aptChanges(
  reader: Reader,
  runApt: RunApt,
  patience: Patience = { everyMs: 1000, forMs: 60_000 },
) {
  return defineChanges({
    async applyAll(steps, context, { startWithin }) {
      const startBefore = performance.now() + startWithin;
      const { groups } = context;
      const [first] = steps;
      if (first?.key.startsWith('source/')) {
        // A plan for a source has this one step.
        const { managed } = context;
        if (first.action === 'release') {
          return releaseSource(reader, groups, managed, first);
        }
        return first.action === 'retire'
          ? retireSource(reader, groups, managed, first, startBefore)
          : applySource(reader, groups, managed, first, startBefore);
      }
      const managed = managedPackages(context.managed);
      const { native } = (await readPackages(reader, [])) ?? {};
      if (!native) {
        return { kind: 'blocked', reason: 'Cannot read the dpkg package database.' };
      }
      const wanted = selectedBy(groups, native);
      return transact<Managed[string]>(reader, runApt, {
        native,
        patience,
        recheckPaths: async () => sourcePathProblem(reader, groups, context.managed),
        replan: async () => plan(reader, context),
        requested: ({ action, key }) => action === 'uninstall' || wanted.has(key),
        startWithin: startBefore - performance.now(),
        stateOf: ({ action, key }, { version }) => {
          const sources = wanted.get(key);
          // Without a record, a package that was there before is adopted.
          const adopted = managed[key]?.adopted ?? action !== 'install';
          return sources ? { adopted, sources, version: version! } : null;
        },
        steps,
      });
    },
    confirm: async (steps, context) => confirm(reader, steps, context),
    input,
    plan: async (context) => plan(reader, context),
    state,
  });
}
