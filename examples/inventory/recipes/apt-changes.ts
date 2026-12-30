import { defineChanges } from '@handspike/api/recipe.js';
import type { ChangeContext, Confirmation, Step } from '@handspike/api/recipe.js';
import { z } from 'zod';

import {
  compare,
  input,
  isAbsent,
  memoryOnly,
  readCandidates,
  readIndexes,
  readPackages,
  snapshot,
  some,
} from './apt-native.js';
import type { Package, Reader } from './apt-native.js';
import { keepConfiguration, target, transact as carryOut } from './apt-transaction.js';
import type { Patience, RunApt } from './apt-transaction.js';

const state = z.strictObject({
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
function selections(groups: Context['groups'], native: string) {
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

/**
 * Settings of the Node that make a simulation say less. Apt leaves out its warning about protected
 * packages when it only downloads or is very quiet, and with an assumed yes it ends before it
 * simulates their removal. The real run keeps these settings of the Node.
 */
const sayEverything = [
  'APT::Get::Download-Only=false',
  'APT::Get::Assume-Yes=false',
  // What apt uses by itself when its output is not a terminal.
  'quiet=1',
].flatMap((setting) => ['-o', setting]);

function simulate(reader: Reader, ...args: string[]) {
  const options = [...memoryOnly, ...keepConfiguration, ...sayEverything];
  return reader.read(['apt-get', ...options, '--simulate', ...args]);
}

/** What apt would leave of one package. A removal leaves nothing. */
type Effect = { before?: string; after: z.infer<typeof target> | null };

/** An effect that agrees with dpkg, and whether apt protects the package from a removal. */
type Change = Effect & { action: string; essential: boolean };

/** Read every effect from a simulation, or undefined when any line or the total disagrees. */
function effects(report: string, native: string) {
  const found = new Map<string, Effect>();
  const configured = new Set<string>();
  const total = { changed: 0, removed: 0 };
  for (const line of report.split('\n')) {
    const [verb, name] = line.split(' ', 2);
    if (!name || !verb || !['Inst', 'Conf', 'Remv', 'Purg'].includes(verb)) {
      continue;
    }
    const key = name.includes(':') ? name : `${name}:${native}`;
    if (verb === 'Conf') {
      configured.add(key);
      continue;
    }
    const removes = verb !== 'Inst';
    // Inst name [installed] (proposed origins [architecture]), then notes about the order.
    const [, before, version, architecture] =
      (removes
        ? /^\S+ \S+ \[([^\]\s]+)\]/u.exec(line)
        : /^\S+ \S+(?: \[([^\]\s]+)\])? \((\S+) (?:.*? )?\[([a-z0-9-]+)\]\)/u.exec(line)) ?? [];
    if (found.has(key) || (removes ? !before : !version || !architecture)) {
      return undefined;
    }
    if (
      architecture &&
      key !== `${key.split(':')[0]}:${architecture === 'all' ? native : architecture}`
    ) {
      return undefined;
    }
    found.set(key, {
      after: version && architecture ? { architecture, version } : null,
      ...(before ? { before } : {}),
    });
    total[removes ? 'removed' : 'changed'] += 1;
  }
  const summary =
    /^(\d+) upgraded, (\d+) newly installed, (?:(\d+) reinstalled, )?(?:(\d+) downgraded, )?(\d+) to remove and \d+ not upgraded\.$/mu.exec(
      report,
    );
  if (!summary) {
    return undefined;
  }
  const [upgraded, added, reinstalled, downgraded, removed] = summary
    .slice(1)
    .map((count) => Number(count ?? 0));
  const changed = upgraded! + added! + reinstalled! + downgraded!;
  const complete =
    total.changed === changed &&
    total.removed === removed &&
    // Apt configures what it unpacks. Anything else is work it would finish for another package.
    [...configured].every((key) => found.get(key)?.after);
  return complete ? found : undefined;
}

/**
 * The packages in a simulated removal that apt protects, or undefined when its warning cannot be
 * read. Apt protects more than dpkg marks, such as itself, and refuses to remove any of them.
 */
function protectedByApt(report: string, native: string) {
  const [, listed] =
    /^WARNING: The following essential packages will be removed\.\n.*\n((?: {2}.*\n)*)/mu.exec(
      report,
    ) ?? [];
  if (listed === undefined) {
    return report.includes('essential packages will be removed') ? undefined : new Set<string>();
  }
  // A name can be followed by the package that needs it.
  const names = listed
    .replaceAll(/\(due to [^)]*\)/gu, '')
    .split(/\s+/u)
    .filter(Boolean);
  return names.length
    ? new Set(names.map((name) => (name.includes(':') ? name : `${name}:${native}`)))
    : undefined;
}

/** The packages whose upgrade apt defers on this machine because it is released in phases. */
async function deferred(reader: Reader, native: string) {
  const report = await simulate(reader, 'upgrade');
  if (report === undefined) {
    return undefined;
  }
  const names =
    /^The following upgrades have been deferred due to phasing:\n((?: .*(?:\n|$))+)/mu.exec(
      report,
    )?.[1] ?? '';
  return new Set(
    names
      .split(/\s+/u)
      .filter(Boolean)
      .map((name) => (name.includes(':') ? name : `${name}:${native}`)),
  );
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
  const waiting = phased.length ? await deferred(reader, native) : new Set<string>();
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

/** Say which selections apt cannot satisfy. Its own explanation can name private sources. */
async function explainFailure(reader: Reader, request: string[]) {
  if ((await simulate(reader, 'install')) === undefined) {
    return 'Apt cannot simulate any change. Installed packages may have unmet dependencies. Run "apt-get --simulate install" on the Node to see why.';
  }
  const failing: string[] = [];
  // Each try takes up to a second, so a long list gets the general reason.
  for (const item of request.length <= 16 ? request : []) {
    // eslint-disable-next-line no-await-in-loop
    if ((await simulate(reader, 'install', item)) === undefined) {
      failing.push(item.replace(/-$/u, ''));
    }
  }
  const subject = failing.length ? some(failing) : 'these changes together';
  return `Apt cannot satisfy the dependencies of ${subject}. Simulate the change on the Node to see why.`;
}

const disagrees = 'The apt simulation cannot be read in full or disagrees with the dpkg listing.';

/**
 * Simulate one transaction for the whole request and check it against the dpkg listing. An empty
 * request matters too: apt refuses it when installed packages have unmet dependencies.
 */
async function transact(
  reader: Reader,
  native: string,
  rows: Map<string, Package>,
  request: string[],
): Promise<Map<string, Change> | Blocked> {
  const report = await simulate(reader, 'install', ...request);
  if (report === undefined) {
    return { blocked: await explainFailure(reader, request) };
  }
  const found = effects(report, native);
  const essential = protectedByApt(report, native);
  const honored = request.every((item) =>
    item.endsWith('-') ? found?.get(item.slice(0, -1))?.after === null : found?.get(item)?.after,
  );
  if (!found || !essential || !honored) {
    return { blocked: disagrees };
  }
  const result = new Map<string, Change>();
  for (const [key, effect] of found) {
    const row = rows.get(key);
    const installed = row && !isAbsent(row) ? row.version : undefined;
    if (effect.before !== installed) {
      return { blocked: disagrees };
    }
    let action = effect.after ? 'install' : 'remove';
    if (effect.after && installed !== undefined) {
      // eslint-disable-next-line no-await-in-loop
      const relation = await compare(reader, effect.after.version, installed);
      if (!relation) {
        return { blocked: `Cannot compare the versions of ${key}.` };
      }
      action = { newer: 'upgrade', older: 'downgrade', same: 'reinstall' }[relation];
    }
    if (request.includes(`${key}-`)) {
      action = 'uninstall';
    }
    result.set(key, { ...effect, action, essential: essential.has(key) });
  }
  return result;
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

// dpkg-query expands these fields.
// eslint-disable-next-line no-template-curly-in-string
const essentialFormat = '${Essential}${Protected}\\t${Package}\\t${Architecture}\\n';

/** What dpkg itself marks. A missing mark says nothing, because apt protects more. */
async function readEssential(reader: Reader, native: string) {
  const listing = await reader.read(['dpkg-query', '-W', `-f=${essentialFormat}`]);
  if (!listing) {
    return undefined;
  }
  return new Set(
    listing
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([flags]) => flags?.includes('yes'))
      .map(([, name, architecture]) => `${name}:${architecture === 'all' ? native : architecture}`),
  );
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

  const unfinished = packages.filter((row) => !row.installed && !isAbsent(row));
  if (unfinished.length) {
    const list = some(unfinished.map((row) => `${row.key} (${row.status})`));
    return {
      blocked: `dpkg has unfinished work: ${list}. Any apt command would act on it. Repair it first.`,
    };
  }
  const evidence = await readIndexes(reader);
  if (evidence.status !== 'present') {
    const count =
      evidence.expected === undefined
        ? ''
        : ` ${evidence.present} of ${evidence.expected} are present.`;
    return {
      blocked: `Required package indexes are missing or unreadable.${count} Refresh them on the Node.`,
    };
  }
  const facts = await decide(reader, native, rows, wanted, managed);
  if ('blocked' in facts) {
    return facts;
  }
  const changes = await transact(reader, native, rows, facts.request);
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
      return carryOut<Managed[string]>(reader, runApt, {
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
