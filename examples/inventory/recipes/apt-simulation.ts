import type { z } from 'zod';

import {
  compare,
  isAbsent,
  memoryOnly,
  naming,
  readIndexes,
  readSources,
  some,
} from './apt-native.js';
import type { Package, Reader } from './apt-native.js';
import { keepConfiguration, keepLists, plainOutput } from './apt-transaction.js';
import type { target } from './apt-transaction.js';

// What apt would do, read without a lock and without a change. A plan and a task both start here.

/** Why no apt command may run, or undefined when dpkg has finished its work. */
export function unfinishedWork(packages: Package[]) {
  const unfinished = packages.filter((row) => !row.installed && !isAbsent(row));
  return unfinished.length
    ? naming(
        unfinished.map((row) => `${row.key} (${row.status})`),
        `${unfinished.length} of the packages`,
        (list) =>
          `dpkg has unfinished work: ${list}. Any apt command would act on it. Repair it first.`,
      )
    : undefined;
}

/** Why no transaction can be worked out, or undefined when dpkg and the indexes are in order. */
export async function obstacle(reader: Reader, packages: Package[]) {
  const unfinished = unfinishedWork(packages);
  if (unfinished) {
    return unfinished;
  }
  const evidence = await readIndexes(reader);
  if (evidence.status === 'present') {
    return undefined;
  }
  const count =
    evidence.expected === undefined
      ? ''
      : ` ${evidence.present} of ${evidence.expected} are present.`;
  return `Required package indexes are missing or unreadable.${count} Refresh them on the Node.`;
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
  const options = [
    ...memoryOnly,
    ...keepConfiguration,
    ...keepLists,
    ...plainOutput,
    ...sayEverything,
  ];
  return reader.read(['apt-get', ...options, '--simulate', ...args]);
}

/** What apt would leave of one package. A removal leaves nothing. */
type Effect = { before?: string; after: z.infer<typeof target> | null };

/** An effect that agrees with dpkg, and whether apt protects the package from a removal. */
export type Change = Effect & { action: string; essential: boolean };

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
export async function readDeferred(reader: Reader, native: string) {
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

// dpkg-query expands these fields.
// eslint-disable-next-line no-template-curly-in-string
const essentialFormat = '${Essential}${Protected}\\t${Package}\\t${Architecture}\\n';

/** What dpkg itself marks. A missing mark says nothing, because apt protects more. */
export async function readEssential(reader: Reader, native: string) {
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
export async function simulateChanges(
  reader: Reader,
  native: string,
  rows: Map<string, Package>,
  request: string[],
): Promise<Map<string, Change> | { blocked: string }> {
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

/**
 * The packages that a transaction upgrades beside its own ones, and that were built from the same
 * source as one of those. A source that dpkg does not tell counts as another one.
 */
export async function readSiblings(
  reader: Reader,
  native: string,
  changes: Map<string, Change>,
  isOwn: (key: string) => boolean,
) {
  const moving = [...changes.keys()].filter((key) => changes.get(key)!.action === 'upgrade');
  const others = moving.filter((key) => !isOwn(key));
  if (!others.length) {
    return new Set<string>();
  }
  const sources = await readSources(reader, native);
  const own = new Set(moving.filter(isOwn).map((key) => sources.get(key)));
  return new Set(others.filter((key) => sources.has(key) && own.has(sources.get(key))));
}
