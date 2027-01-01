import type { Step } from '@handspike/api/recipe.js';

import {
  compare,
  isAbsent,
  naming,
  readPackages,
  selectedBy,
  snapshot,
  some,
} from './apt-native.js';
import type { Package, Policy, Reader } from './apt-native.js';
import type { Groups, Observed, Prior, SourceHost } from './apt-sources.js';

// Whether a source that no group declares can leave the Node. This only reads.

/** A source that the Node or the Hub has a record of and that no group declares. */
export type Dropped = {
  before: Observed;
  file: string;
  name: string;
  /** The Node has a record of it. */
  recorded: boolean;
};
type Blocked = { blocked: string; steps?: Step[] };
/** A null step means that every dropped source left is needed by packages that can go. */
type Judgement = Blocked | { dropped: string[]; step: Step | null };

type Lists = 'complete' | 'incomplete' | 'none';
type Evidence = {
  /** What a plan must not leave without a source: managed or selected, and not removed. */
  covered: Package[];
  /** The packages that the remaining sources supply, each with the lists that offer its candidate. */
  remaining: Map<string, string[]>;
  /** What each source alone is seen to supply, by its name. */
  sources: Map<string, { lists: Lists; supplied: Set<string> }>;
  wanted: Map<string, string[]>;
};

/** Below this priority apt installs a version only on request, or never. */
const usable = (offer: { priority: number } | undefined) =>
  offer !== undefined && offer.priority >= 100;

const incomparable = { blocked: 'dpkg cannot compare the versions of a package and its sources.' };

/** Whether a version can stand in for the installed one, or undefined when dpkg cannot say. */
async function replaces(reader: Reader, version: string, { version: installed }: Package) {
  const relation = installed && (await compare(reader, version, installed));
  return relation ? relation !== 'older' : undefined;
}

/** The covered packages whose candidate the lists of these sources back. */
async function suppliedByAll(reader: Reader, covered: Package[], view: Map<string, Policy>) {
  const found = new Map<string, string[]>();
  for (const row of covered) {
    const { candidate, offers } = view.get(row.key) ?? {};
    const offer = candidate === undefined ? undefined : offers?.get(candidate);
    if (candidate === undefined || !offer || !usable(offer)) {
      continue;
    }
    // Keep dpkg processes serial on small Nodes.
    // eslint-disable-next-line no-await-in-loop
    const fits = await replaces(reader, candidate, row);
    if (fits === undefined) {
      return undefined;
    }
    if (fits) {
      found.set(row.key, [...new Set(offer.origins)]);
    }
  }
  return found;
}

/** The covered packages that one source offers, whatever apt would choose beside it or from it. */
async function suppliedAlone(reader: Reader, covered: Package[], view: Map<string, Policy>) {
  const found = new Set<string>();
  for (const row of covered) {
    for (const [version, offer] of view.get(row.key)?.offers ?? []) {
      if (found.has(row.key) || !usable(offer)) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const fits = await replaces(reader, version, row);
      if (fits === undefined) {
        return undefined;
      }
      if (fits) {
        found.add(row.key);
      }
    }
  }
  return found;
}

async function gather(
  reader: Reader,
  host: SourceHost,
  {
    dropped,
    files,
    groups,
    managed,
  }: { dropped: Dropped[]; files: string[]; groups: Groups; managed: Prior },
): Promise<Evidence | Blocked> {
  const own = Object.keys(managed).filter((key) => 'adopted' in managed[key]!);
  const names = Object.values(groups).flatMap((group) => group.packages);
  const listing = await readPackages(reader, [...names, ...own]);
  if (!listing) {
    return { blocked: 'Cannot read the dpkg package database.' };
  }
  const { native, packages } = listing;
  const wanted = selectedBy(groups, native);
  const covered = packages
    .filter((row) => !isAbsent(row) && (wanted.has(row.key) || own.includes(row.key)))
    .toSorted((one, other) => (one.key < other.key ? -1 : 1));
  const keys = covered.map((row) => row.key);
  const untrusted = await host.untrusted();
  if (!untrusted) {
    return { blocked: 'Cannot read which package lists apt trusts.' };
  }
  const apart = new Set([...dropped.map((source) => source.file), ...untrusted]);
  if (untrusted.some((file) => !files.includes(file))) {
    // A Node can keep its main list elsewhere.
    apart.add(host.main);
  }
  const rest = await host.view(
    files.filter((file) => !apart.has(file)),
    keys,
    native,
  );
  if (!rest) {
    return { blocked: 'Cannot read what the remaining apt sources supply.' };
  }
  const remaining = await suppliedByAll(reader, covered, rest);
  if (!remaining) {
    return incomparable;
  }
  const sources: Evidence['sources'] = new Map();
  for (const { before, file, name } of dropped) {
    if (before.active) {
      // Keep one apt process resident at a time.
      // eslint-disable-next-line no-await-in-loop
      const lists = await host.lists(file, before.active);
      const readable = untrusted.includes(file) ? [] : keys;
      // Apt refuses to work with a default release that no source in view has, and then the setting
      // changes no priority. Where the source has it, clearing it could hide what the source supplies.
      const view =
        // eslint-disable-next-line no-await-in-loop
        (await host.view([file], readable, native)) ??
        // eslint-disable-next-line no-await-in-loop
        (await host.view([file], readable, native, ['-o', 'APT::Default-Release=']));
      if (!lists || !view) {
        return { blocked: `Cannot read the package lists of the source ${name}.` };
      }
      // eslint-disable-next-line no-await-in-loop
      const supplied = await suppliedAlone(reader, covered, view);
      if (!supplied) {
        return incomparable;
      }
      sources.set(name, { lists, supplied });
    }
  }
  return { covered, remaining, sources, wanted };
}

/** A package that keeps the plan from going on, and the source that it is about. */
type Stop = { lacking: boolean; name: string; row: Package };

function findStops(dropped: Dropped[], { covered, remaining, sources, wanted }: Evidence): Stop[] {
  return dropped.flatMap(({ before, name }) => {
    const source = sources.get(name);
    // Without all the lists of a source that had them, nothing shows all that it supplies.
    const lacking = before.verified !== null && source?.lists === 'incomplete';
    return covered
      .filter(({ held, key }) => {
        const needed = source?.supplied.has(key) && (held || wanted.has(key));
        return !remaining.has(key) && (lacking || needed);
      })
      .map((row) => ({ lacking, name, row }));
  });
}

/** Show the packages that stop the plan, and say what can be done about them. */
function stopped(stops: Stop[], wanted: Map<string, string[]>): Blocked {
  const rows = new Map(stops.map(({ row }) => [row.key, row]));
  const names = [...new Set(stops.map(({ name }) => name))];
  const lacking = stops.some((stop) => stop.lacking);
  const ways = [
    ...(lacking ? ['run "apt-get update" on the Node'] : []),
    'restore its declaration',
    'declare a replacement',
    ...([...rows.keys()].some((key) => wanted.has(key))
      ? ['drop the packages from every group']
      : []),
    // Without a hold, missing lists or a selection would still stop the plan.
    ...(stops.some((stop) => !stop.lacking && stop.row.held && !wanted.has(stop.row.key))
      ? ['release a hold with "apt-mark unhold"']
      : []),
    'hand managed packages back',
  ];
  const advice = `To go on, ${ways.slice(0, -1).join(', ')} or ${ways.at(-1)}.`;
  const lists = lacking ? ' Package lists of a dropped source are missing or untrusted.' : '';
  return {
    blocked: naming(
      [...rows.keys()],
      `${rows.size} of the packages`,
      (list) =>
        `No other source supplies ${list}, so the dropped source ${some(names, '', 1)} must stay.${lists} ${advice}`,
    ),
    steps: [...rows].map(([key, row]) => ({
      action: null,
      before: snapshot(row),
      key,
      reason: [
        ...stops
          .filter((stop) => stop.row.key === key)
          .map((stop) =>
            stop.lacking
              ? `Package lists of the dropped source ${stop.name} are missing or untrusted, and no other source supplies this package.`
              : `It needs the dropped source ${stop.name}.`,
          ),
        ...(wanted.has(key) ? [`Selected by ${wanted.get(key)!.join(', ')}.`] : []),
        ...(row.held ? ['On hold in dpkg.'] : []),
      ].join(' '),
    })),
  };
}

function retirement({ before, name }: Dropped, evidence: Evidence | undefined): Step {
  const { lists, supplied } = evidence?.sources.get(name) ?? { lists: 'none' };
  const rows = evidence?.covered.filter(({ key }) => supplied?.has(key)) ?? [];
  const packages = Object.fromEntries(
    rows.map(({ key, version }) => [
      key,
      { origins: evidence!.remaining.get(key)!, version: version! },
    ]),
  );
  return {
    action: 'retire',
    before: { ...before, lists, packages },
    key: `source/${name}`,
    privileged: true,
    proposed: null,
    reason: 'No group declares this source, and no package needs it.',
  };
}

/** Judge all dropped sources together. Each plan then takes the first that is ready, or none. */
export async function judge(
  reader: Reader,
  host: SourceHost,
  context: { dropped: Dropped[]; files: string[]; groups: Groups; managed: Prior },
): Promise<Judgement> {
  const { dropped } = context;
  const names = dropped.map(({ name }) => name);
  // Apt takes nothing from a source whose file is gone, so no package can need it.
  const evidence = dropped.some(({ before }) => before.active)
    ? await gather(reader, host, context)
    : undefined;
  if (evidence && 'blocked' in evidence) {
    return evidence;
  }
  const stops = evidence ? findStops(dropped, evidence) : [];
  if (evidence && stops.length) {
    return stopped(stops, evidence.wanted);
  }
  const gone = dropped.find(({ recorded }) => !recorded);
  if (gone) {
    return {
      dropped: names,
      step: {
        action: 'release',
        before: gone.before,
        key: `source/${gone.name}`,
        reason: 'No group declares this source. Its file and its record are gone from the Node.',
      },
    };
  }
  const free = dropped.find(({ name }) => {
    const supplied = evidence?.sources.get(name)?.supplied ?? new Set<string>();
    return [...supplied].every((key) => evidence?.remaining.has(key));
  });
  return { dropped: names, step: free ? retirement(free, evidence) : null };
}
