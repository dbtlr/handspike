import { defineChanges } from '@handspike/api/recipe.js';
import type { ChangeContext, Confirmation, Step } from '@handspike/api/recipe.js';
import { z } from 'zod';

import {
  compare,
  input,
  isAbsent,
  readCandidates,
  readPackages,
  snapshot,
  some,
} from './apt-native.js';
import type { Package, Reader } from './apt-native.js';
import { obstacle, readDeferred, readEssential, simulateChanges } from './apt-simulation.js';
import type { Change } from './apt-simulation.js';
import { target, transact } from './apt-transaction.js';
import type { Patience, RunApt } from './apt-transaction.js';

export const state = z.strictObject({
  adopted: z.boolean(),
  sources: z.array(z.string()),
  version: z.string(),
});
type Managed = Record<string, z.infer<typeof state>>;
type Context = ChangeContext<z.infer<typeof input>, z.infer<typeof state>>;
type Blocked = { blocked: string; steps?: Step[] };

/** What the recipe lets apt do, as root. Any other change stops the plan. */
const carried = new Set(['install', 'uninstall', 'upgrade']);

/** The groups that select each `name:architecture`. A bare name means the native architecture. */
export function selections(groups: Context['groups'], native: string) {
  const wanted = new Map<string, string[]>();
  for (const [group, { packages }] of Object.entries(groups)) {
    for (const name of packages) {
      const key = name.includes(':') ? name : `${name}:${native}`;
      const sources = wanted.get(key) ?? [];
      if (!sources.includes(group)) {
        sources.push(group);
      }
      wanted.set(key, sources);
    }
  }
  return wanted;
}

type Facts = {
  /** Why a selected package keeps its version, or is not installed. */
  notes: Map<string, string>;
  /** What to ask apt for: a key to install or upgrade, or a key with a final `-` to remove. */
  request: string[];
};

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
    const relation = candidate?.indexed && (await compare(reader, candidate.version, row.version!));
    if (candidate?.indexed && !relation) {
      return { blocked: `Cannot compare the versions of ${key}.` };
    }
    if (!candidate?.indexed) {
      notes.set(key, 'Apt has no candidate from an index.');
    } else if (relation === 'older') {
      notes.set(key, `Apt prefers the older ${candidate.version}. It stays.`);
    } else if (relation === 'newer' && row.held) {
      notes.set(key, `On hold in dpkg. ${candidate.version} waits.`);
    } else if (relation === 'newer') {
      if (candidate.phased) {
        phased.push({ key, version: candidate.version });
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
    sources,
  }: {
    action: string | null;
    note: string | undefined;
    prior: Managed[string] | undefined;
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
  } else {
    parts.push(
      action === 'install'
        ? 'Apt adds it for this plan. It stays unmanaged.'
        : 'No group selects it. Apt changes it for this plan.',
    );
  }
  return [...parts, ...(note ? [note] : [])].join(' ');
}

/** Why the plan must not touch this package, or undefined when a review can allow it. */
function objection(
  key: string,
  { action, essential: guarded }: Change,
  { essential, row, selected }: { essential: Set<string>; row?: Package; selected: boolean },
) {
  const what = `${action === 'uninstall' ? 'remove' : action} ${key}`;
  if (row?.held) {
    return `${what}, which is on hold`;
  }
  if ((guarded || essential.has(key)) && (action === 'remove' || action === 'uninstall')) {
    return `${what}, which is essential`;
  }
  if (action === 'install' || action === 'uninstall' || (selected && action === 'upgrade')) {
    return undefined;
  }
  return `${what}, which ${selected ? 'a group selects' : 'no group selects'}`;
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

async function plan(reader: Reader, { groups, handBack, managed }: Context) {
  const names = Object.values(groups).flatMap((group) => group.packages);
  // A managed package that dpkg no longer lists needs a row too.
  const listing = await readPackages(reader, [...names, ...Object.keys(managed)]);
  if (!listing) {
    return { blocked: 'Cannot read the dpkg package database.' };
  }
  const { native, packages } = listing;
  const rows = new Map(packages.map((row) => [row.key, row]));
  const wanted = selections(groups, native);
  if (handBack) {
    return handBackSteps(rows, wanted, managed);
  }

  const problem = await obstacle(reader, packages);
  if (problem) {
    return { blocked: problem };
  }
  const facts = await decide(reader, native, rows, wanted, managed);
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
      change && objection(key, change, { essential, row, selected: sources !== undefined });
    if (objected) {
      objections.push(objected);
    }
    const note = change ? undefined : facts.notes.get(key);
    const step: Step = {
      action,
      before: snapshot(row),
      key,
      reason: describe(row, { action, note, prior, sources }),
    };
    if (change) {
      step.proposed = change.after;
      if (carried.has(change.action)) {
        step.privileged = true;
      }
    }
    steps.push(step);
  }
  return objections.length ? { blocked: `Apt would ${some(objections, '; ')}.`, steps } : steps;
}

/**
 * The lost steps whose package is now as its step proposed. An adoption or a release proposes
 * nothing on the machine, so the planner decides those again.
 */
async function confirm(reader: Reader, steps: Step[], { groups, managed }: Context) {
  const keys = steps.map((step) => step.key);
  const listing = await readPackages(reader, keys);
  if (!listing) {
    return [];
  }
  const rows = new Map(listing.packages.map((row) => [row.key, row]));
  const wanted = selections(groups, listing.native);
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
      const { groups, managed } = context;
      const { native } = (await readPackages(reader, [])) ?? {};
      if (!native) {
        return { kind: 'blocked', reason: 'Cannot read the dpkg package database.' };
      }
      const wanted = selections(groups, native);
      return transact<Managed[string]>(reader, runApt, {
        native,
        patience,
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
