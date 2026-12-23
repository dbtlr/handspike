import { z } from 'zod';

import { unknownAtLimit } from '../executor/bounded.js';
import type { Executor, RunOptions } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { packageKey } from './schema.js';
import type { BrewItem, PackageObservation, PackageUpdate } from './schema.js';
import { compareNumeric } from './versions.js';

/** One installed Homebrew formula, cask, or tap, under the full name brew gives it. */
export type BrewRow = {
  manager: 'brew';
  kind: BrewItem['kind'];
  name: string;
  /** Every installed version brew lists, newest first as brew prints them; none for a tap. */
  versions: string[];
  /** brew's request evidence for a formula. brew keeps none for a cask or a tap. */
  reason: 'direct' | 'dependency' | 'unknown';
  outdated: boolean;
  candidate?: string;
  update?: PackageUpdate;
};

export type BrewReading = {
  installed: boolean;
  writable: boolean;
  otherOwner: boolean;
  rows: BrewRow[];
};

/** A Homebrew installation found in a known tree. */
export type BrewInstall = {
  /** The launcher in the tree, run by its path, so a `brew` on PATH never stands in for it. */
  launcher: string;
  /** The managed account can write and search the repository and the prefix folders brew changes. */
  writable: boolean;
  /** Another account owns the repository. Reported only; ownership is never changed. */
  otherOwner: boolean;
};

/** The outcome of one change. The detail names the command, never what brew printed. */
export type Changed = { ok: boolean; detail: string };

/**
 * What a package lane needs from one manager: where it is, what is installed with which versions,
 * what is outdated, and how to install, upgrade, and remove exactly one declared item. Reads
 * reject, naming the manager and never its output, when the manager cannot answer.
 */
export type PackageAdapter = {
  manager: BrewItem['manager'];
  /** Null when the manager is not installed in a known place. */
  locate(executor: Executor, items?: readonly BrewItem[]): Promise<BrewInstall | null>;
  /** Every installed item, read locally and offline, with `outdated` false. */
  installed(executor: Executor, install: BrewInstall): Promise<BrewRow[]>;
  /**
   * Names of outdated items by kind. Without `greedy`, brew's default check of everything; with
   * it, only those installed casks, checked greedily.
   */
  outdated(executor: Executor, install: BrewInstall, greedy?: readonly string[]): Promise<Outdated>;
  install(executor: Executor, install: BrewInstall, item: BrewItem): Promise<Changed>;
  /** Upgrades the installed item by its installed name, greedily only for a greedy cask. */
  upgrade(
    executor: Executor,
    install: BrewInstall,
    item: BrewItem,
    row?: BrewRow,
  ): Promise<Changed>;
  remove(executor: Executor, install: BrewInstall, item: BrewItem, row?: BrewRow): Promise<Changed>;
};

const release = z.object({
  name: z.string(),
  current_version: z.string().nullish(),
  pinned: z.boolean().optional(),
});
export type Outdated = { formula: z.infer<typeof release>[]; cask: z.infer<typeof release>[] };

/**
 * Homebrew's repository trees, in the order machine inspection checks them: Apple silicon,
 * Intel, and Linux. The launcher is `bin/brew` in the tree, which is outside PATH on many Macs.
 */
export function homebrewTrees(home: string): string[] {
  return [
    '/opt/homebrew',
    '/usr/local/Homebrew',
    '/home/linuxbrew/.linuxbrew/Homebrew',
    childPath(home, '.linuxbrew/Homebrew'),
  ];
}

/**
 * Finds the first complete Homebrew tree among its arguments without launching brew, as machine
 * inspection does. Prints `found <index> <yes|no> <own|other>`, `unknown` when something stands at
 * a tree that is not a complete installation and no later tree is, or `none`. Write access covers
 * the repository and each of the prefix folders brew changes that exists; the prefix is the
 * repository's parent when the repository is named `Homebrew`, as on Intel.
 */
export const locateScript = `
missing() {
  error=$(ls -d "$1" 2>&1) && return 1
  case "$error" in *": No such file or directory") return 0;; *) return 1;; esac
}
result=none
index=0
for tree in "$@"; do
  if [ -f "$tree/bin/brew" ] && [ -x "$tree/bin/brew" ] &&
     [ -f "$tree/Library/Homebrew/brew.sh" ] && [ -r "$tree/Library/Homebrew/brew.sh" ] &&
     [ -f "$tree/Library/Homebrew/brew.rb" ] && [ -r "$tree/Library/Homebrew/brew.rb" ]; then
    case "$tree" in */Homebrew) prefix=\${tree%/Homebrew};; *) prefix=$tree;; esac
    writable=yes
    # Homebrew's Keg.must_be_writable_directories also checks existing link
    # destinations, even for formulae that do not use those destinations.
    set -- "$tree"
    for part in Cellar Caskroom bin etc include lib opt sbin share var/homebrew/locks var/homebrew/linked var/log \
        etc/bash_completion.d lib/cps lib/pkgconfig share/aclocal share/doc share/info share/locale share/man \
        share/man/man1 share/man/man2 share/man/man3 share/man/man4 share/man/man5 share/man/man6 \
        share/man/man7 share/man/man8 share/cps share/zsh share/zsh/site-functions share/pwsh share/pwsh/completions; do
      set -- "$@" "$prefix/$part"
    done
    # Uninstall can unlink executables before noticing an unwritable keg.
    # The declaration schema excludes whitespace and glob characters.
    for formula in $HANDSPIKE_BREW_FORMULAE; do
      lock="$prefix/var/homebrew/locks/$formula.formula.lock"
      if [ ! -w "$lock" ] && ! missing "$lock"; then writable=no; fi
      rack="$prefix/Cellar/$formula"
      set -- "$@" "$rack"
      for keg in "$rack"/*; do
        if [ -d "$keg" ]; then set -- "$@" "$keg"; fi
      done
    done
    for dir in "$@"; do
      if [ -d "$dir" ]; then
        if ! { [ -w "$dir" ] && [ -x "$dir" ]; }; then writable=no; fi
      elif ! missing "$dir"; then
        writable=no
      fi
    done
    owner=other
    if [ -O "$tree" ]; then owner=own; fi
    printf 'found %s %s %s\\n' "$index" "$writable" "$owner"
    exit 0
  elif ! missing "$tree"; then
    result=unknown
  fi
  index=$((index + 1))
done
printf '%s\\n' "$result"
`;

/** Keeps a user's greedy preference from widening a check or an upgrade the fleet did not ask for. */
const base = {
  HOMEBREW_NO_ENV_HINTS: '1',
  HOMEBREW_NO_AUTO_UPDATE: '1',
  HOMEBREW_NO_ANALYTICS: '1',
  HOMEBREW_UPGRADE_GREEDY: '',
  HOMEBREW_UPGRADE_GREEDY_CASKS: '',
};
/** Local reads that never refresh metadata or ask Homebrew's API. */
const offline = { ...base, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_FROM_API: '1' };
/**
 * A change to the named item alone: no installed-but-outdated upgrade from install, no upgrade of
 * dependents, no cleanup of other versions or formulae, no tap refresh, and no sudo.
 */
const exact = {
  ...base,
  HOMEBREW_NO_AUTO_UPDATE: '1',
  HOMEBREW_NO_AUTOREMOVE: '1',
  HOMEBREW_NO_INSTALL_UPGRADE: '1',
  HOMEBREW_NO_INSTALL_CLEANUP: '1',
  HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1',
  HOMEBREW_NO_SUDO: '1',
};

const readTimeout = 120_000;
const outdatedTimeout = 600_000;
const changeTimeout = 3_600_000;

/** brew's stdout, or a rejection that names the command and the exit code and nothing it printed. */
async function brewOutput(
  executor: Executor,
  install: BrewInstall,
  args: string[],
  options: RunOptions,
): Promise<string> {
  const ran = await executor.run(install.launcher, args, options);
  if (ran === undefined) {
    throw new Error(`Homebrew could not start for brew ${args.join(' ')}`);
  }
  // Named outdated checks return 1 when an update exists. A failed lookup
  // can also return 1, so require a report naming one of the requested casks.
  if (ran.code === 1 && args[0] === 'outdated' && args[2] === '--greedy') {
    const names = args.slice(4);
    const { cask } = outdatedOf(ran.stdout);
    if (
      cask.some(({ name: value }) =>
        names.some((name) => value === name || value === shortName(name)),
      )
    ) {
      return ran.stdout;
    }
  }
  if (ran.code !== 0) {
    throw new Error(`Homebrew failed brew ${args.join(' ')} with code ${ran.code}`);
  }
  return ran.stdout;
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** `name version…` lines. A line with no version fails, since brew lists one for every keg. */
function versionsOf(text: string, what: string): Map<string, string[]> {
  const listed = new Map<string, string[]>();
  for (const line of lines(text)) {
    const [name, ...versions] = line.split(/\s+/u);
    if (name === undefined || versions.length === 0 || listed.has(name)) {
      throw new Error(`Homebrew listed ${what} in a shape handspike does not know`);
    }
    listed.set(name, versions);
  }
  return listed;
}

/** The last part of a full name: what brew keys a keg or a Caskroom entry by. */
const shortName = (name: string) => name.slice(name.lastIndexOf('/') + 1).toLowerCase();

/**
 * Full names keyed by short name. brew installs one formula, or one cask, per short name, so the
 * two listings must name the same set.
 */
function fullNames(text: string, short: ReadonlyMap<string, unknown>, what: string) {
  const full = new Map(lines(text).map((name) => [shortName(name), name]));
  const shorts = [...short.keys()].map((name) => name.toLowerCase());
  if (full.size !== short.size || shorts.some((name) => !full.has(name))) {
    throw new Error(`Homebrew's listings of installed ${what} disagree`);
  }
  return full;
}

const outdatedSchema = z.object({
  formulae: z.array(release),
  casks: z.array(release),
});

/** brew can print an auto-update report on stdout before the JSON, so it is read from its first `{` line. */
function outdatedOf(text: string): Outdated {
  const start = text.search(/^\{/mu);
  try {
    const parsed = outdatedSchema.parse(JSON.parse(start < 0 ? '' : text.slice(start)));
    return {
      formula: parsed.formulae,
      cask: parsed.casks,
    };
  } catch {
    throw new Error('Homebrew reported outdated items in a shape handspike does not know');
  }
}

const verbs = {
  install: { formula: ['install', '--formula'], cask: ['install', '--cask'], tap: ['tap'] },
  upgrade: { formula: ['upgrade', '--formula'], cask: ['upgrade', '--cask'], tap: [] },
  remove: { formula: ['uninstall', '--formula'], cask: ['uninstall', '--cask'], tap: ['untap'] },
} as const;

async function change(executor: Executor, install: BrewInstall, args: string[]): Promise<Changed> {
  const command = `brew ${args.join(' ')}`;
  const ran = await unknownAtLimit(
    executor.run(install.launcher, args, { env: exact, timeoutMs: changeTimeout }),
  );
  if (ran === undefined) {
    return { ok: false, detail: `${command} could not start` };
  }
  return ran.code === 0
    ? { ok: true, detail: `ran ${command}` }
    : { ok: false, detail: `${command} exited with code ${ran.code}` };
}

/** The Homebrew adapter. It never runs a `brew` found on PATH, and never changes ownership. */
export const brewAdapter: PackageAdapter = {
  manager: 'brew',
  async locate(executor, items = []) {
    const trees = homebrewTrees(executor.home);
    const ran = await executor.run('/bin/sh', ['-c', locateScript, 'sh', ...trees], {
      env: {
        LC_ALL: 'C',
        HANDSPIKE_BREW_FORMULAE: items
          .filter((item) => item.kind === 'formula')
          .map((item) => shortName(item.name))
          .join(' '),
      },
      timeoutMs: readTimeout,
    });
    const answer = ran?.code === 0 ? ran.stdout.trim() : undefined;
    if (answer === 'none') {
      return null;
    }
    const found = /^found (\d+) (yes|no) (own|other)$/u.exec(answer ?? '');
    const tree = found ? trees[Number(found[1])] : undefined;
    if (!found || tree === undefined) {
      throw new Error(
        answer === 'unknown'
          ? 'Homebrew may be installed, but its installation could not be verified'
          : 'Homebrew could not be located',
      );
    }
    return {
      launcher: childPath(tree, 'bin/brew'),
      writable: found[2] === 'yes',
      otherOwner: found[3] === 'other',
    };
  },
  async installed(executor, install) {
    const read = (args: string[]) =>
      brewOutput(executor, install, args, { env: offline, timeoutMs: readTimeout });
    const formulae = versionsOf(await read(['list', '--formula', '--versions']), 'formulae');
    const formulaNames = fullNames(
      await read(['list', '--formula', '--full-name']),
      formulae,
      'formulae',
    );
    const casks = versionsOf(await read(['list', '--cask', '--versions']), 'casks');
    const caskNames = fullNames(await read(['list', '--cask', '--full-name']), casks, 'casks');
    const taps = lines(await read(['tap']));
    const row = (
      kind: BrewRow['kind'],
      name: string,
      versions: string[],
      reason: BrewRow['reason'],
    ): BrewRow => ({
      manager: 'brew',
      kind,
      name,
      versions,
      reason,
      outdated: false,
    });
    return [
      ...[...formulae].map(([short, versions]) =>
        row('formula', formulaNames.get(short.toLowerCase())!, versions, 'unknown'),
      ),
      ...[...casks].map(([short, versions]) =>
        row('cask', caskNames.get(short.toLowerCase())!, versions, 'unknown'),
      ),
      ...taps.map((name) => row('tap', name, [], 'unknown')),
    ];
  },
  async outdated(executor, install, greedy) {
    // Refresh stale API data without updating the Homebrew installation or its taps.
    const env = { ...base, HOMEBREW_FORCE_API_AUTO_UPDATE: '1' };
    const args =
      greedy === undefined
        ? ['outdated', '--json=v2']
        : ['outdated', '--cask', '--greedy', '--json=v2', ...greedy];
    return outdatedOf(
      await brewOutput(executor, install, args, { env, timeoutMs: outdatedTimeout }),
    );
  },
  install: (executor, install, item) =>
    change(executor, install, [...verbs.install[item.kind], item.name]),
  upgrade(executor, install, item, row) {
    if (item.kind === 'tap') {
      return Promise.resolve({ ok: false, detail: 'a tap has no version to upgrade' });
    }
    const greedy = item.kind === 'cask' && item.greedy ? ['--greedy'] : [];
    return change(executor, install, [
      ...verbs.upgrade[item.kind],
      ...greedy,
      row?.name ?? item.name,
    ]);
  },
  remove(executor, install, item, row) {
    // Plain uninstall leaves older kegs in place. Never force a cask or ignore dependents.
    const allKegs = item.kind === 'formula' && row && row.versions.length > 1 ? ['--force'] : [];
    return change(executor, install, [
      ...verbs.remove[item.kind],
      ...allKegs,
      row?.name ?? item.name,
    ]);
  },
};

/** Compare the upstream version before a formula revision (_2) or cask build (,105). */
function newerRelease(installed: string, candidate: string) {
  const parts = /^(\d+(?:\.\d+)*)(?:[_,](\d+(?:\.\d+)*))?$/u;
  const left = parts.exec(installed);
  const right = parts.exec(candidate);
  if (!left || !right) {
    return false;
  }
  return (
    (compareNumeric(left[1]!, right[1]!) || compareNumeric(left[2] ?? '0', right[2] ?? '0')) > 0
  );
}

export function brewOffer(row: BrewRow, listing: Outdated | undefined, item?: BrewItem): BrewRow {
  if (row.kind === 'tap') {
    return row;
  }
  // Older CLIs require the boolean. Only a positive answer sets it.
  if (!listing) {
    return { ...row, update: { status: 'unknown', reason: 'Homebrew update lookup failed' } };
  }
  const offered = listing[row.kind].find(
    ({ name }) =>
      name.toLowerCase() === row.name.toLowerCase() || name.toLowerCase() === shortName(row.name),
  );
  if (!offered) {
    return row;
  }
  const candidate = offered.current_version;
  // Homebrew has reported openssl@3 3.6.4 as outdated against 3.5.10.
  // Its outdated list can describe a rollback as well as an upgrade.
  if (candidate) {
    const higher = row.versions.find((v) => newerRelease(v, candidate));
    if (higher) {
      return {
        ...row,
        candidate,
        outdated: false,
        update: { status: 'held', reason: `refusing to downgrade ${higher} to ${candidate}` },
      };
    }
  }
  const result = { ...row, outdated: true, ...(candidate ? { candidate } : {}) };
  if (item?.state !== 'present') {
    return result;
  }
  if (offered.pinned) {
    return { ...result, update: { status: 'held', reason: 'Homebrew pin' } };
  }
  if (!item.version) {
    return { ...result, update: { status: 'held', reason: 'no version declared, install only' } };
  }
  return { ...result, update: { status: 'eligible', ...(candidate ? { target: candidate } : {}) } };
}

/**
 * Every installed formula, cask, and tap, with versions, request evidence, and update status. The
 * casks among `items` that opt in to greedy are checked greedily as well; no other is. A reading
 * that fails rejects, so it never stands for an empty inventory.
 */
export async function readBrew(
  executor: Executor,
  items: readonly BrewItem[],
  previous?: PackageObservation['rows'],
): Promise<BrewReading> {
  const install = await brewAdapter.locate(executor, items);
  if (install === null) {
    return { installed: false, writable: false, otherOwner: false, rows: [] };
  }
  const rows = await brewAdapter.installed(executor, install);
  // Keep these metadata queries out of drift checks. Disabling the API here
  // causes brew to clone homebrew/core on a writable installation.
  if (rows.some((row) => row.kind === 'formula')) {
    const reasons = async (flag: string) =>
      new Set(
        lines(
          await brewOutput(executor, install, ['list', '--formula', flag], {
            env: base,
            timeoutMs: readTimeout,
          }),
        ),
      );
    const requested = await reasons('--installed-on-request');
    const dependencies = await reasons('--no-installed-on-request');
    for (const row of rows) {
      if (row.kind !== 'formula') {
        continue;
      }
      const name = shortName(row.name);
      const direct = requested.has(name);
      if (direct !== dependencies.has(name)) {
        row.reason = direct ? 'direct' : 'dependency';
      }
    }
  }
  const cache = new Map(
    previous
      ?.filter((row) => row.update?.status !== 'unknown')
      .map((row) => [packageKey(row), row]),
  );
  if (
    previous &&
    rows.every(
      (row) =>
        JSON.stringify(cache.get(packageKey(row))?.versions) === JSON.stringify(row.versions),
    )
  ) {
    for (const row of rows) {
      const prior = cache.get(packageKey(row))!;
      row.outdated = prior.outdated;
      if (prior.candidate !== undefined) {
        row.candidate = prior.candidate;
      }
      if (prior.update) {
        row.update = prior.update;
      }
    }
    return { installed: true, writable: install.writable, otherOwner: install.otherOwner, rows };
  }
  const outdated = await brewAdapter.outdated(executor, install).catch(() => undefined);
  const greedy = rows
    .filter((row) => items.some((item) => item.greedy && matchesPackage(row, item)))
    .map((row) => row.name);
  const greedily = greedy.length
    ? await brewAdapter.outdated(executor, install, greedy).catch(() => undefined)
    : undefined;
  return {
    installed: true,
    writable: install.writable,
    otherOwner: install.otherOwner,
    rows: rows.map((row) => {
      const item = items.find((each) => matchesPackage(row, each));
      return brewOffer(row, item?.greedy ? greedily : outdated, item);
    }),
  };
}

/**
 * True when the row is exactly the declared item: the same manager and kind, and the same name in
 * any letter case, with an official tap spelled out or not. Another tap's item of the same short
 * name, an alias, and an old name never match.
 */
export function matchesPackage(
  row: Pick<BrewRow, 'manager' | 'name' | 'kind'>,
  item: BrewItem,
): boolean {
  return packageKey(row) === packageKey(item);
}

/**
 * An installed row of the item's kind that brew keys under the same short name as the item, but
 * that is another item: installing or removing the declared one would act on it or collide.
 */
export function namesake(rows: readonly BrewRow[], item: BrewItem): BrewRow | undefined {
  if (item.kind === 'tap') {
    return undefined;
  }
  return rows.find(
    (row) =>
      row.kind === item.kind &&
      shortName(row.name) === shortName(item.name) &&
      !matchesPackage(row, item),
  );
}
