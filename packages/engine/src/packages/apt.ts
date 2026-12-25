import { unknownAtLimit } from '../executor/bounded.js';
import type { Executor } from '../executor/executor.js';
import { asRoot } from '../executor/sudo.js';
import type {
  AptItem,
  AptObservation,
  AptOperation,
  AptPeer,
  AptUnfinished,
  PackageUpdate,
} from './schema.js';
import { comparisons, debianRelease, within } from './versions.js';

/**
 * The apt adapter (docs/packages.md, "apt items"). It reads as the managed account, offline,
 * against the index already on the Node, and changes through sudo. Every tool runs from `/usr/bin`,
 * never from PATH alone.
 */
export const aptTools = {
  aptGet: '/usr/bin/apt-get',
  aptMark: '/usr/bin/apt-mark',
  aptCache: '/usr/bin/apt-cache',
  dpkgQuery: '/usr/bin/dpkg-query',
} as const;

/** The folder of apt's package index, the lists `apt-get update` downloads. */
export const aptLists = '/var/lib/apt/lists';

/** dpkg's journal: a file here is a run that was interrupted, as apt itself checks. */
export const dpkgJournal = '/var/lib/dpkg/updates';

/** What `dpkg-query -W` prints for each package, one tab-separated line each. */
export const dpkgFormat = `\${Package}\\t\${Architecture}\\t\${Version}\\t\${db:Status-Want}\\t\${db:Status-Eflag}\\t\${db:Status-Status}\\n`;

/**
 * apt-get's options for every run that names a package: the name stands for the one package of
 * that name, never for a regular expression apt falls back to when no package has it, and a
 * removal keeps configuration files whatever apt's configuration says.
 */
const aptGetOptions = ['-o', 'APT::Cmd::Pattern-Only=true', '-o', 'APT::Get::Purge=false'];

/**
 * What every change runs through sudo as root, before its own arguments: noninteractive, keeping a
 * configuration file the operator changed, and waiting up to two minutes for another apt or dpkg
 * to release its lock. It never lets apt change a held package.
 */
export const aptGetPrefix = [
  ...asRoot,
  'DEBIAN_FRONTEND=noninteractive',
  aptTools.aptGet,
  '-y',
  '-q',
  ...aptGetOptions,
  '-o',
  'Dpkg::Options::=--force-confdef',
  '-o',
  'Dpkg::Options::=--force-confold',
  '-o',
  'DPkg::Lock::Timeout=120',
];

const readTimeout = 120_000;
const refreshTimeout = 600_000;
const changeTimeout = 3_600_000;

/**
 * Checks for apt's tools, given as arguments, without running them, then prints `absent`, or
 * `present <interrupted> <index>`: `yes` when dpkg's journal holds an entry, as apt itself checks,
 * and the time of the last refresh, or `none` when the lists folder holds no package list.
 * `apt-get update` stamps each list with the mirror's time but touches the `partial` folder on
 * every refresh, so the newest of those is the last refresh. Nothing else in the folder counts:
 * an install that downloads a package rewrites `auxfiles` on a `mirror+file:` source.
 */
export const inspectScript = `
for tool in "$@"; do
  if ! { [ -f "$tool" ] && [ -x "$tool" ]; }; then echo absent; exit 0; fi
done
interrupted=no
for entry in ${dpkgJournal}/*; do
  case \${entry##*/} in ''|*[!0-9]*) ;; *) interrupted=yes;; esac
done
index=none
for list in ${aptLists}/*_Packages*; do
  if [ -f "$list" ]; then
    index=$(/usr/bin/stat -c %Y ${aptLists}/partial ${aptLists}/*_Packages* ${aptLists}/*Release 2>/dev/null | /usr/bin/sort -n | /usr/bin/tail -n 1)
    break
  fi
done
printf 'present %s %s\\n' "$interrupted" "$index"
`;

export type AptInspection =
  | { present: false }
  | { present: true; interrupted: boolean; refreshedAt: string | null };

/** A package `apt-mark hold` keeps, in whatever state dpkg lists it. */
export type AptHeld = Pick<AptPackage, 'name' | 'architecture'>;

/** One package dpkg lists in a state other than not installed or only configuration files kept. */
export type AptPackage = {
  /** Bare for the native architecture or `all`, else `name:arch`, as apt prints it. */
  name: string;
  architecture: string;
  version: string;
  /** `apt-mark hold` keeps the package as it is. */
  held: boolean;
  /** dpkg's state for the package, `installed` when nothing is left to do for it. */
  state: string;
  /** dpkg does nothing with the package until it is unpacked again, as after a failed unpack. */
  reinstall: boolean;
};

/**
 * One package dpkg lists as present, an unfinished one too, with why it was installed and, when the Node has an index, its update. */
export type AptRow = {
  manager: 'apt';
  name: string;
  architecture: string;
  versions: string[];
  /** `direct` for `apt-mark showmanual`, `dependency` for `showauto`, else `unknown`. */
  reason: 'direct' | 'dependency' | 'unknown';
  /** Absent when the Node has no package index, so the update status is unknown. */
  candidate?: string;
  outdated?: boolean;
  held: boolean;
};

export type AptReading = {
  /** apt's tools are in `/usr/bin`. */
  installed: boolean;
  /** When the package index was last refreshed, or null when the Node has none. */
  refreshedAt: string | null;
  /** dpkg reports that an earlier run was interrupted. */
  interrupted: boolean;
  rows: AptRow[];
  /** Every package `apt-mark hold` keeps, installed or not. */
  held: AptHeld[];
  /** Every package dpkg has not finished installing, whichever packages the reading asked for. */
  unfinished: AptUnfinished[];
};

/** The outcome of one change. The detail names the command, never what apt printed. */
export type AptChanged = { ok: boolean; detail: string };

/** The states in which dpkg holds nothing of a package but, at most, its configuration files. */
const gone = new Set(['not-installed', 'config-files']);

/** `name` without `:arch` when the architecture is the native one or `all`. */
export function canonicalAptName(name: string, native: string): string {
  const [base, architecture] = name.split(':');
  return architecture === native || architecture === 'all' ? (base ?? name) : name;
}

/**
 * The packages `dpkg-query -W -f <dpkgFormat>` lists, other than those not installed or of which
 * only configuration files remain; every package held, in any state, since a hold on a package
 * that is not installed still stops apt from installing it; and the native architecture, which is
 * the `dpkg` package's.
 */
export function parseDpkgList(text: string): {
  native: string;
  packages: AptPackage[];
  held: AptHeld[];
} {
  const lines = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split('\t'));
  if (lines.some((fields) => fields.length !== 6)) {
    throw new Error('dpkg-query answered in a shape handspike does not know');
  }
  const native = lines.find(([name]) => name === 'dpkg')?.[1];
  if (native === undefined || native === '') {
    throw new Error("dpkg-query did not list dpkg, so the Node's architecture is unknown");
  }
  const listed = lines.map(
    ([name = '', architecture = '', version = '', want, flag, status = '']) => ({
      row: {
        name: canonicalAptName(`${name}:${architecture}`, native),
        architecture,
        version,
        held: want === 'hold',
        state: status,
        reinstall: flag === 'reinstreq',
      },
      present: !gone.has(status),
    }),
  );
  return {
    native,
    packages: listed.flatMap(({ row, present }) => (present ? [row] : [])),
    held: listed.flatMap(({ row: { name, architecture, held } }) =>
      held ? [{ name, architecture }] : [],
    ),
  };
}

/** The packages dpkg has not finished with: any apt command tries to finish them first. */
export const unfinishedPackages = (packages: readonly AptPackage[]): AptUnfinished[] =>
  packages.flatMap(({ architecture, name, reinstall, state, version }) =>
    state === 'installed'
      ? []
      : [{ architecture, name, state, version, ...(reinstall && { reinstall }) }],
  );

/**
 * The unfinished packages that hold a change of `item`: all of them, since any apt command also
 * finishes them or fails. The one change that works is the removal of the only one itself, unless
 * dpkg wants it unpacked again first.
 */
export function unfinishedInTheWay(
  item: AptItem,
  unfinished: readonly AptUnfinished[] = [],
): readonly AptUnfinished[] {
  const [only] = unfinished;
  const removesIt =
    item.state === 'absent' &&
    unfinished.length === 1 &&
    only !== undefined &&
    !only.reinstall &&
    matchesApt(only, item);
  return removesIt ? [] : unfinished;
}

const namedUnfinished = 5;

function nameUnfinished(packages: readonly AptUnfinished[]) {
  const rest = packages.length - namedUnfinished;
  const named = packages
    .slice(0, namedUnfinished)
    .map(({ name, state, version }) => `${name} ${version} (${state})`)
    .join(', ');
  return rest > 0 ? `${named} and ${String(rest)} more` : named;
}

/** Names the unfinished packages, what they hold, and the operator's next step, for a person. */
export function describeUnfinished(unfinished: readonly AptUnfinished[]): string {
  // dpkg leaves a package half-installed with no error flag when a script of its removal fails, and
  // `dpkg --configure -a` does nothing for it.
  const removing = unfinished.filter((each) => each.state === 'half-installed' && !each.reinstall);
  const installing = unfinished.filter((each) => !removing.includes(each));
  const reinstall = installing.filter((each) => each.reinstall);
  const names = removing.map(({ name }) => name);
  const left = [
    ...(installing.length ? [`installing ${nameUnfinished(installing)}`] : []),
    ...(removing.length ? [`removing ${nameUnfinished(removing)}`] : []),
  ];
  // Any apt command first tries a failed removal again, so its cause comes before the rest.
  const steps = [
    ...(removing.length
      ? [
          `fix what made ${unfinished.length === 1 ? 'its removal' : `the removal of ${names.join(', ')}`} fail`,
        ]
      : []),
    ...(reinstall.length
      ? [
          `run sudo apt-get install --reinstall ${reinstall.map(({ name, version }) => `${name}=${version}`).join(' ')}`,
        ]
      : []),
    ...(removing.length ? [`run sudo apt-get remove ${names.join(' ')}`] : []),
    ...(reinstall.length < installing.length ? ['run sudo dpkg --configure -a'] : []),
  ];
  return `dpkg has not finished ${left.join(', or ')}, so Handspike holds every apt change; ${steps.join(', ')} on the Node, then plan again`;
}

/** The names `apt-mark showmanual` or `showauto` prints, one a line. */
export const parseMarks = (text: string): Set<string> =>
  new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  );

/** What `apt-cache policy` says of each package it was asked about, by the name it heads. */
export function parsePolicy(
  text: string,
): Map<string, { installed: string | null; candidate: string | null }> {
  const result = new Map<string, { installed: string | null; candidate: string | null }>();
  let current: { installed: string | null; candidate: string | null } | undefined;
  for (const line of text.split('\n')) {
    const heading = /^(\S+):$/u.exec(line);
    if (heading) {
      current = { installed: null, candidate: null };
      result.set(heading[1]!, current);
      continue;
    }
    const field = /^ {2}(Installed|Candidate): (\S+)$/u.exec(line);
    if (field && current) {
      const value = field[2] === '(none)' ? null : field[2]!;
      if (field[1] === 'Installed') {
        current.installed = value;
      } else {
        current.candidate = value;
      }
    }
  }
  return result;
}

/** The packages a simulated `apt-get -s` run removes, each as its `Remv` or `Purg` line names it. */
export const parseRemovals = (text: string): string[] =>
  text.split('\n').flatMap((line) => {
    const removed = /^(?:Remv|Purg) (\S+)/u.exec(line);
    return removed ? [removed[1]!] : [];
  });

/** One package a simulated run installs, or moves `from` its installed version. */
type AptMove = { name: string; from?: string | undefined; to?: string | undefined };

/** What a simulated `apt-get -s` run installs or moves, each as its `Inst` line names it. */
const parseMoves = (text: string, native: string): AptMove[] =>
  [...text.matchAll(/^Inst (\S+)(?: \[([^\]\s]+)\])?(?: \((\S+))?/gmu)].map(
    ([, name, from, to]) => ({
      name: canonicalAptName(name!, native),
      from,
      to,
    }),
  );

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

/** dpkg's order of one character of a non-digit part: `~` sorts before anything, letters next. */
function weight(c: string | undefined): number {
  if (c === undefined || isDigit(c)) {
    return 0;
  }
  if (/[A-Za-z]/u.test(c)) {
    return c.charCodeAt(0);
  }
  return c === '~' ? -1 : c.charCodeAt(0) + 256;
}

/** dpkg's comparison of an upstream version or a revision. */
function compareFragment(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !isDigit(a[i])) || (j < b.length && !isDigit(b[j]))) {
      const difference = weight(a[i]) - weight(b[j]);
      if (difference !== 0) {
        return difference;
      }
      i++;
      j++;
    }
    while (a[i] === '0') {
      i++;
    }
    while (b[j] === '0') {
      j++;
    }
    let first = 0;
    while (isDigit(a[i]) && isDigit(b[j])) {
      first ||= a.charCodeAt(i) - b.charCodeAt(j);
      i++;
      j++;
    }
    if (isDigit(a[i])) {
      return 1;
    }
    if (isDigit(b[j])) {
      return -1;
    }
    if (first !== 0) {
      return first;
    }
  }
  return 0;
}

function versionParts(version: string) {
  const colon = version.indexOf(':');
  const epoch = colon === -1 ? 0 : Number(version.slice(0, colon));
  const rest = version.slice(colon + 1);
  const dash = rest.lastIndexOf('-');
  return dash === -1
    ? { epoch, upstream: rest, revision: '' }
    : { epoch, upstream: rest.slice(0, dash), revision: rest.slice(dash + 1) };
}

/** Compares two Debian versions as `dpkg --compare-versions` does: negative when `a` is older. */
export function compareDebianVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  return (
    Math.sign(left.epoch - right.epoch) ||
    Math.sign(compareFragment(left.upstream, right.upstream)) ||
    Math.sign(compareFragment(left.revision, right.revision))
  );
}

export function aptSatisfies(item: Pick<AptItem, 'version'>, version: string) {
  if (!item.version || item.version === 'latest') {
    return true;
  }
  const range = comparisons(item.version, debianRelease);
  return range
    ? within(version, range, compareDebianVersions)
    : compareDebianVersions(version, item.version) === 0;
}

/** Ranges only follow apt's choice. An explicit pin names its own target. */
export function aptUpdate(
  item: AptItem,
  installed: string | undefined,
  candidate: string | undefined,
): PackageUpdate {
  if (!candidate) {
    return { status: 'unknown', reason: 'apt candidate unknown' };
  }
  const pin = item.version && debianRelease(item.version) ? item.version : undefined;
  if (pin && installed && aptSatisfies(item, installed)) {
    return compareDebianVersions(candidate, installed) > 0
      ? { status: 'held', reason: `pinned at ${pin}` }
      : { status: 'current' };
  }
  const target = pin ?? candidate;
  if (!aptSatisfies(item, target)) {
    return { status: 'held', reason: `apt candidate ${target} is outside ${item.version}` };
  }
  if (installed) {
    const order = compareDebianVersions(target, installed);
    if (order < 0) {
      return { status: 'held', reason: `refusing to downgrade ${installed} to ${target}` };
    }
    if (order === 0) {
      return { status: 'current' };
    }
    if (!item.version) {
      return { status: 'held', reason: 'no version declared, install only' };
    }
  }
  return { status: 'eligible', target };
}

/** True when the installed package is the one the item names: by architecture when it names one. */
export function matchesApt(row: Pick<AptPackage, 'name' | 'architecture'>, item: AptItem) {
  const [base, architecture] = item.name.split(':');
  return architecture === undefined
    ? row.name === base
    : row.name.split(':')[0] === base && row.architecture === architecture;
}

async function read(executor: Executor, program: string, args: string[]): Promise<string> {
  const command = `${program.slice(program.lastIndexOf('/') + 1)} ${args.join(' ')}`;
  const ran = await executor.run(program, args, {
    cwd: '/',
    env: { LC_ALL: 'C' },
    timeoutMs: readTimeout,
  });
  if (ran === undefined) {
    throw new Error(`${command} could not start`);
  }
  if (ran.code !== 0) {
    throw new Error(`${command} failed with code ${ran.code}`);
  }
  return ran.stdout;
}

async function change(executor: Executor, args: string[], timeoutMs: number): Promise<AptChanged> {
  const command = `apt-get ${args.join(' ')}`;
  const ran = await unknownAtLimit(
    executor.run('/usr/bin/sudo', [...aptGetPrefix, ...args], {
      cwd: '/',
      input: '',
      isolated: true,
      timeoutMs,
    }),
  );
  if (ran === undefined) {
    return { ok: false, detail: `${command} could not start` };
  }
  return ran.code === 0
    ? { ok: true, detail: `ran ${command}` }
    : { ok: false, detail: `${command} exited with code ${ran.code}` };
}

type Transaction = { args: string[] } | { hold: string };

/** What the other declared packages allow a change to do. */
export type AptGuards = Pick<AptOperation, 'aptPins' | 'aptPeers'>;

function describeMove({ name, from, to = 'an unknown version' }: AptMove) {
  if (from === undefined) {
    return `install ${name} ${to}`;
  }
  return from === to
    ? `replace ${name} ${from} with another build of that version`
    : `move ${name} from ${from} to ${to}`;
}

/** Why the peer's permission refuses the move, or undefined when it allows it. */
function refusal({ within: range }: AptPeer, move: AptMove) {
  if (range && move.to !== undefined && aptSatisfies({ version: range }, move.to)) {
    return undefined;
  }
  return `${describeMove(move)}, ${range ? `outside ${range}` : 'which has no permission to change automatically'}`;
}

/** Why one of `peers` refuses what else a removal would do, or undefined when none does. */
export function removalRefusal(
  peers: readonly AptPeer[],
  moves: readonly AptMove[],
  native: string,
): string | undefined {
  for (const peer of peers) {
    const move = moves.find(({ name }) => name === canonicalAptName(peer.name, native));
    const refused = move && refusal(peer, move);
    if (refused) {
      return refused;
    }
  }
  return undefined;
}

/** What apt would install or move, by name, or undefined when it refuses to plan the change. */
async function simulate(executor: Executor, args: string[], native: string) {
  const ran = await executor.run(aptTools.aptGet, [...aptGetOptions, '-s', ...args], {
    cwd: '/',
    env: { LC_ALL: 'C' },
    timeoutMs: readTimeout,
  });
  return ran?.code === 0
    ? new Map(parseMoves(ran.stdout, native).map((move) => [move.name, move]))
    : undefined;
}

/**
 * Keep other pins at their installed versions in apt's solver, including on the real write.
 * Only-upgrade usually preserves their auto marks, but apt can mark a named peer manual when
 * nothing installed needed it before and the new target version does. On a fresh install, naming
 * a peer would mark it manual, and naming a missing pin could install it. In those cases let apt
 * change only the requested package. The simulation explains the hold before an independent
 * attempt starts.
 *
 * Every other declared package may move only as its permission allows. An upgrade's real write
 * names each at the version the simulation gave it, installed or not, and excludes, as `name-`,
 * one that stays absent though the index offers it. An index or a package that changes in between
 * then fails the write. Naming a version can itself change the plan, as when the index offers
 * another build of the installed version, so a second simulation of the exact write must agree.
 */
async function transaction(
  executor: Executor,
  argument: string,
  upgrade: boolean,
  { aptPins: pins = [], aptPeers = [] }: AptGuards = {},
): Promise<Transaction> {
  const args = ['install', ...(upgrade ? ['--only-upgrade'] : []), '--no-remove'];
  if (!pins.length && !aptPeers.length) {
    return { args: [...args, argument] };
  }
  const { packages, native } = await aptAdapter.packages(executor);
  const target = canonicalAptName(argument.split('=')[0]!, native);
  const protectedNames = new Set(pins.map((name) => canonicalAptName(name, native)));
  const hold = pins.length
    ? `apt cannot change ${target} while protecting pinned packages ${pins.join(', ')}`
    : `apt cannot plan the change of ${target}`;
  if (protectedNames.has(target)) {
    return { hold };
  }
  const peers = packages.filter((row) => protectedNames.has(row.name));
  const single = pins.length > 0 && (!upgrade || peers.length !== protectedNames.size);
  if (single) {
    args.push('--trivial-only');
  }
  args.push(argument);
  if (!single) {
    for (const peer of peers) {
      if (!debianRelease(peer.version)) {
        return { hold };
      }
      args.push(`${peer.name}=${peer.version}`);
    }
  }
  const moves = await simulate(executor, args, native);
  if (
    !moves?.has(target) ||
    [...moves.keys()].some((name) => protectedNames.has(name) || (single && name !== target))
  ) {
    return { hold };
  }
  const named: string[] = [];
  const absent: string[] = [];
  for (const peer of aptPeers) {
    const name = canonicalAptName(peer.name, native);
    const move = moves.get(name);
    const refused = move && refusal(peer, move);
    if (refused) {
      return { hold: `apt cannot change ${target}: it would also ${refused}` };
    }
    const version = move?.to ?? packages.find((row) => row.name === name)?.version;
    if (version === undefined) {
      absent.push(name);
    } else if (debianRelease(version)) {
      named.push(`${name}=${version}`);
    } else {
      return { hold };
    }
  }
  if (!upgrade || single) {
    return { args };
  }
  // apt fails the whole change over an excluded name that it does not know.
  const offered = await aptAdapter.candidates(
    executor,
    absent.map((name) => ({ name, version: null })),
  );
  const guards = [...named, ...[...offered.keys()].map((name) => `${name}-`)];
  if (!guards.length) {
    return { args };
  }
  const exact = [...args, ...guards];
  const confirmed = await simulate(executor, exact, native);
  if (!confirmed) {
    return { hold: `apt cannot change ${target} together with ${guards.join(', ')}` };
  }
  const added = [...confirmed.values()].filter(({ name, from, to }) => {
    const move = moves.get(name);
    return !move || move.from !== from || move.to !== to;
  });
  if (added.length) {
    return {
      hold: `apt cannot change ${target}: it would also ${added.map(describeMove).join(' and ')}`,
    };
  }
  const dropped = [...moves.keys()].filter((name) => !confirmed.has(name));
  return dropped.length
    ? { hold: `apt cannot change ${target}: its plan no longer changes ${dropped.join(', ')}` }
    : { args: exact };
}

async function install(executor: Executor, argument: string, upgrade: boolean, guards?: AptGuards) {
  const plan = await transaction(executor, argument, upgrade, guards);
  return 'hold' in plan
    ? { ok: false, detail: plan.hold }
    : change(executor, plan.args, changeTimeout);
}

export const aptAdapter = {
  manager: 'apt' as const,
  /**
   * Whether apt's tools are in `/usr/bin`, and, when they are, whether dpkg reports an interrupted
   * run and when the package index was last refreshed, or null when the Node has none.
   */
  async inspect(executor: Executor): Promise<AptInspection> {
    const ran = await executor.run(
      '/bin/sh',
      ['-c', inspectScript, 'sh', ...Object.values(aptTools)],
      {
        cwd: '/',
        env: { LC_ALL: 'C' },
        timeoutMs: readTimeout,
      },
    );
    const answer = ran?.code === 0 ? ran.stdout.trim() : undefined;
    if (answer === 'absent') {
      return { present: false };
    }
    const found = /^present (yes|no) (none|\d+)$/u.exec(answer ?? '');
    if (!found) {
      throw new Error("apt's state could not be read");
    }
    return {
      present: true,
      interrupted: found[1] === 'yes',
      refreshedAt: found[2] === 'none' ? null : new Date(Number(found[2]) * 1000).toISOString(),
    };
  },
  /** Every package dpkg lists as present, and the native architecture. */
  async packages(executor: Executor) {
    return parseDpkgList(await read(executor, aptTools.dpkgQuery, ['-W', '-f', dpkgFormat]));
  },
  /** The packages apt marks as manually and as automatically installed. */
  async marks(executor: Executor) {
    return {
      manual: parseMarks(await read(executor, aptTools.aptMark, ['showmanual'])),
      auto: parseMarks(await read(executor, aptTools.aptMark, ['showauto'])),
    };
  },
  /** Only the preferred candidate counts. A stale or incomplete answer grants no change. */
  async candidates(executor: Executor, rows: readonly { name: string; version: string | null }[]) {
    const result = new Map<string, string>();
    if (!rows.length) {
      return result;
    }
    const policy = parsePolicy(
      await read(executor, aptTools.aptCache, ['policy', ...rows.map((r) => r.name)]),
    );
    for (const row of rows) {
      const offer = policy.get(row.name);
      if (offer?.installed === row.version && offer.candidate && debianRelease(offer.candidate)) {
        result.set(row.name, offer.candidate);
      }
    }
    return result;
  },
  /**
   * What else apt would do as it removes the named package, from an unprivileged simulation: the
   * other packages it would remove, and those it would install or move, as when another package can
   * depend on either of two. Null when apt refuses to plan the removal.
   */
  async removes(
    executor: Executor,
    name: string,
    native: string,
  ): Promise<{ others: string[]; moves: AptMove[] } | null> {
    const ran = await executor.run(aptTools.aptGet, [...aptGetOptions, '-s', 'remove', name], {
      cwd: '/',
      env: { LC_ALL: 'C' },
      timeoutMs: readTimeout,
    });
    if (ran === undefined) {
      throw new Error(`apt-get -s remove ${name} could not start`);
    }
    if (ran.code !== 0) {
      return null;
    }
    const own = canonicalAptName(name, native);
    return {
      others: parseRemovals(ran.stdout)
        .map((removed) => canonicalAptName(removed, native))
        .filter((removed) => removed !== own),
      moves: parseMoves(ran.stdout, native),
    };
  },
  /** Refreshes the package index through sudo, failing when any source fails to download. */
  refresh: (executor: Executor) => change(executor, ['update', '--error-on=any'], refreshTimeout),
  /** Installs the package, failing rather than removing any other. */
  install: (executor: Executor, name: string, guards?: AptGuards) =>
    install(executor, name, false, guards),
  /** Upgrades the installed package alone, failing rather than removing any other. */
  upgrade: (executor: Executor, name: string, guards?: AptGuards) =>
    install(executor, name, true, guards),
  transaction,
  /** Removes the package, keeping its configuration files and its dependencies. */
  remove: (executor: Executor, name: string) => change(executor, ['remove', name], changeTimeout),
};

/**
 * Every installed package with its version, why it was installed, whether it is held, and, when
 * the Node has a package index, whether the index offers a newer version, with every held package,
 * read as the managed account. `wanted` limits the packages read, such as to the declared ones
 * when the inventory is off. A reading that fails rejects, so it never stands for an empty
 * inventory. Unfinished packages are read whatever `wanted` limits, since each holds all apt work.
 */
export async function readApt(
  executor: Executor,
  wanted: (row: AptHeld) => boolean = () => true,
  previous?: AptObservation,
): Promise<AptReading & { native: string | null }> {
  const inspected = await aptAdapter.inspect(executor);
  if (!inspected.present) {
    return {
      installed: false,
      native: null,
      refreshedAt: null,
      interrupted: false,
      rows: [],
      held: [],
      unfinished: [],
    };
  }
  const { native, packages, held } = await aptAdapter.packages(executor);
  const listed = packages.filter(wanted);
  const { manual, auto } = await aptAdapter.marks(executor);
  const { refreshedAt, interrupted } = inspected;
  const cache = new Map(
    previous?.refreshedAt === refreshedAt
      ? previous.rows.filter((row) => row.candidate !== undefined).map((row) => [row.name, row])
      : [],
  );
  const changed = listed.filter((row) => cache.get(row.name)?.versions[0] !== row.version);
  const candidates =
    refreshedAt === null || !changed.length
      ? undefined
      : await aptAdapter.candidates(executor, changed).catch(() => undefined);
  return {
    installed: true,
    native,
    refreshedAt,
    interrupted,
    rows: listed.map((row) => {
      const prior = cache.get(row.name);
      const candidate =
        prior?.versions[0] === row.version ? prior.candidate : candidates?.get(row.name);
      return {
        manager: 'apt',
        name: row.name,
        architecture: row.architecture,
        versions: [row.version],
        reason: manual.has(row.name) ? 'direct' : auto.has(row.name) ? 'dependency' : 'unknown',
        ...(candidate === undefined
          ? {}
          : { candidate, outdated: compareDebianVersions(candidate, row.version) > 0 }),
        held: row.held,
      };
    }),
    held: held.filter(wanted),
    unfinished: unfinishedPackages(packages),
  };
}
