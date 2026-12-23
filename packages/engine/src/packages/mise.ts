import { z } from 'zod';

import { homeRelative } from '../capture/home.js';
import { unknownAtLimit } from '../executor/bounded.js';
import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import type { MiseItem, MiseObservation, PackageUpdate } from './schema.js';
import {
  compareNumeric,
  currentMise,
  followsMise,
  miseSatisfies,
  numericRelease,
} from './versions.js';

/**
 * Where Handspike looks for mise, in order: the official installer's place for the account, then
 * Homebrew's `bin` folders, `/usr/local/bin` and `/usr/bin`. A `mise` found only on PATH never
 * runs. Absolute paths outside the home are given as they are; the first is under the home.
 */
export function miseLaunchers(home: string): string[] {
  return [
    childPath(home, '.local/bin/mise'),
    '/opt/homebrew/bin/mise',
    '/usr/local/bin/mise',
    '/home/linuxbrew/.linuxbrew/bin/mise',
    '/usr/bin/mise',
  ];
}

/** The folders mise writes for the account: its data, its state, and its configuration. */
export function miseFolders(home: string): string[] {
  return [
    childPath(home, '.local/share/mise'),
    childPath(home, '.local/state/mise'),
    childPath(home, '.config/mise'),
    childPath(home, '.config/mise/conf.d'),
  ];
}

/** Handspike's own global mise file, the only one it writes. */
export const handspikeMiseFile = '~/.config/mise/conf.d/handspike.toml';

/** The global mise files that outrank `handspike.toml`, besides a later-sorting `conf.d` file. */
const outrankingFiles = new Set(
  ['config.override.toml', 'config.local.toml', 'mise.toml', 'config.toml'].map(
    (name) => `~/.config/mise/${name}`,
  ),
);

/** True when a global mise file, in the `~/` form, outranks `handspike.toml`. */
export function outranksHandspike(file: string): boolean {
  const confD = '~/.config/mise/conf.d/';
  if (file.startsWith(confD)) {
    const name = file.slice(confD.length);
    return !name.includes('/') && name.endsWith('.toml') && name > 'handspike.toml';
  }
  return outrankingFiles.has(file);
}

/**
 * The global mise file that overrides a declaration of the tool, or null. The file whose entry
 * mise resolves overrides it when `handspike.toml` also asks for the tool, since mise chose the
 * other; before `handspike.toml` asks for it, only a file that outranks it would.
 */
export function miseOverride(tool: Pick<MiseConfigured, 'files' | 'source'>): string | null {
  const { source } = tool;
  if (source === null || source === handspikeMiseFile) {
    return null;
  }
  return tool.files.includes(handspikeMiseFile) || outranksHandspike(source) ? source : null;
}

/** A mise found in a known folder. */
export type MiseInstall = {
  /** The launcher, run by its path. */
  launcher: string;
  /** The account can write each of mise's folders, or create a missing one. */
  writable: boolean;
};

/** One installed mise tool under the name `mise ls` gives it. */
export type MiseRow = {
  manager: 'mise';
  name: string;
  /** Every installed version, in the order mise lists them. */
  versions: string[];
  /** `direct` when a global mise file asks for the tool, else `unknown`. */
  reason: 'direct' | 'unknown';
  /** Whether mise reports an update for a declared or globally requested tool. */
  outdated?: boolean;
  candidate?: string;
  update?: PackageUpdate;
};

/** What mise's global configuration says about one tool, with paths in the `~/` form. */
export type MiseConfigured = {
  /** The global mise files that ask for the tool, in the order `mise config ls` gives them. */
  files: string[];
  /** The file whose entry mise resolves for the tool, or null when no entry resolves. */
  source: string | null;
  /** What `handspike.toml` asks for, when its entry is the one mise resolves; else null. */
  requested: string | null;
  /** The entry of `handspike.toml` resolves to an installed version. */
  met: boolean;
  /** The installed release mise actually activates for the global request. */
  resolved?: string | undefined;
};

export type MiseReading = {
  installed: boolean;
  writable: boolean;
  rows: MiseRow[];
  /** What mise's configuration says about each tool asked about, with its prunable versions. */
  tools: (MiseConfigured & { name: string; prunable: string[] })[];
};

/** The outcome of one change. The detail names the command, never what mise printed. */
export type Changed = { ok: boolean; detail: string };

/**
 * Finds the first launcher among the arguments after the folder count and the folders, without
 * running mise. Prints `found <index> <yes|no>`, `unknown` when something stands at a launcher's
 * place that is not an executable file and no later one is, or `none`. A folder is writable when
 * the account can write and search it, or, when it is missing, its nearest existing parent.
 */
export const locateScript = `
missing() {
  error=$(ls -d "$1" 2>&1) && return 1
  case "$error" in *": No such file or directory") return 0;; *) return 1;; esac
}
count=$1
shift
writable=yes
while [ "$count" -gt 0 ]; do
  dir=$1
  shift
  count=$((count - 1))
  while missing "$dir"; do dir=\${dir%/*}; [ -n "$dir" ] || dir=/; done
  if ! { [ -d "$dir" ] && [ -w "$dir" ] && [ -x "$dir" ]; }; then writable=no; fi
done
result=none
index=0
for launcher in "$@"; do
  if [ -f "$launcher" ] && [ -x "$launcher" ]; then
    printf 'found %s %s\\n' "$index" "$writable"
    exit 0
  elif ! missing "$launcher"; then
    result=unknown
  fi
  index=$((index + 1))
done
printf '%s\\n' "$result"
`;

/**
 * Runs mise from the root folder without any \`MISE_*\` variable the account set, so a
 * \`MISE_GLOBAL_CONFIG_FILE\` or a \`MISE_CONFIG_DIR\` never turns the \`conf.d\` folder off or moves it,
 * and without the XDG folders, so mise uses its default folders under the home.
 * The first argument is the mode: \`read\` runs offline, \`check\` online, \`change\` online and
 * answering yes to any prompt, and \`change-offline\` offline and answering yes. The rest is the
 * launcher and its arguments. A configuration's \`[env]\` never runs, and nothing installs on
 * its own. The variables also override the account's global \`[settings]\`: \`offline\` would make an
 * online run offline, and \`quiet\` or a stricter \`log_level\` would hide the warning that is the
 * only sign of a failed update check.
 */
export const runScript = `
for name in $(env | sed -n 's/^\\(MISE_[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$name"; done
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
export MISE_NO_ENV=1 MISE_AUTO_INSTALL=0 MISE_QUIET=0 MISE_LOG_LEVEL=warn
case $1 in read|change-offline) export MISE_OFFLINE=1;; *) export MISE_OFFLINE=0;; esac
case $1 in change|change-offline) export MISE_YES=1;; esac
shift
exec "$@"
`;

type Mode = 'read' | 'check' | 'change' | 'change-offline';

const readTimeout = 120_000;
const outdatedTimeout = 600_000;
const changeTimeout = 3_600_000;

function run(executor: Executor, install: MiseInstall, mode: Mode, args: string[]) {
  return executor.run(
    '/bin/sh',
    ['-c', runScript, 'handspike-mise', mode, install.launcher, ...args],
    {
      cwd: '/',
      timeoutMs: {
        read: readTimeout,
        check: outdatedTimeout,
        change: changeTimeout,
        'change-offline': changeTimeout,
      }[mode],
    },
  );
}

/** Read mise's output, reporting only the command on failure. */
async function readOutput(
  executor: Executor,
  install: MiseInstall,
  mode: Mode,
  args: string[],
): Promise<string> {
  const command = `mise ${args.join(' ')}`;
  const ran = await run(executor, install, mode, args);
  if (ran === undefined) {
    throw new Error(`mise could not start for ${command}`);
  }
  if (ran.code !== 0) {
    throw new Error(`mise failed ${command} with code ${ran.code}`);
  }
  // Online, mise answers a check it could not make as if nothing were outdated, and says so only
  // in a warning.
  if (mode === 'check' && /^mise (?:WARN|ERROR)\b.*(?:fail|cannot|error)/imu.test(ran.stderr)) {
    throw new Error(`mise could not reach its sources for ${command}`);
  }
  return ran.stdout;
}

async function readJson(
  executor: Executor,
  install: MiseInstall,
  mode: Mode,
  args: string[],
): Promise<unknown> {
  const stdout = await readOutput(executor, install, mode, args);
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new Error(`mise answered mise ${args.join(' ')} in a shape handspike does not know`);
  }
}

function parsed<T>(schema: z.ZodType<T>, value: unknown, command: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`mise answered ${command} in a shape handspike does not know`);
  }
  return result.data;
}

const listing = z.record(
  z.string(),
  z.array(
    z.object({
      version: z.string(),
      requested_version: z.string().optional(),
      source: z.object({ path: z.string() }).optional(),
      installed: z.boolean(),
    }),
  ),
);

const configList = z.array(z.object({ path: z.string(), tools: z.array(z.string()) }));

const outdatedList = z.record(z.string(), z.object({ current: z.string().nullable() }));

async function change(executor: Executor, install: MiseInstall, mode: Mode, args: string[]) {
  const command = `mise ${args.join(' ')}`;
  const ran = await unknownAtLimit(run(executor, install, mode, args));
  if (ran === undefined) {
    return { ok: false, detail: `${command} could not start` };
  }
  return ran.code === 0
    ? { ok: true, detail: `ran ${command}` }
    : { ok: false, detail: `${command} exited with code ${ran.code}` };
}

/** `name` or `name@version`, as `mise use` takes a tool. */
const toolArgument = (item: MiseItem) =>
  item.version === undefined ? item.name : `${item.name}@${item.version}`;

const ageArgs = (age?: string) => (age === undefined ? [] : ['--minimum-release-age', age]);
const releases = z.array(z.object({ version: z.string().min(1).max(256) }));

/** Keep the backend's order for releases such as Java's 27.0.1.1+4. */
async function remote(executor: Executor, install: MiseInstall, item: MiseItem, age?: string) {
  const args = ['ls-remote', '--json', ...ageArgs(age), item.name];
  const listed = parsed(releases, await readJson(executor, install, 'check', args), 'ls-remote');
  const versions = listed.map((r) => r.version);
  return item.version === 'latest'
    ? versions
    : versions.filter(numericRelease).toSorted(compareNumeric);
}

export type MiseOffer = { candidate?: string; outdated?: boolean; update: PackageUpdate };

/** Let mise select a backend's latest stable release. An empty success means none passed the cutoff. */
async function latest(executor: Executor, install: MiseInstall, name: string, age?: string) {
  const value = (
    await readOutput(executor, install, 'check', ['latest', ...ageArgs(age), name])
  ).trim();
  if (!value) {
    return undefined;
  }
  return z
    .string()
    .max(256)
    .regex(/^[^\s@\0]+$/u)
    .parse(value);
}

/** Numeric ranges use numeric order. For other releases require evidence from the same backend. */
async function latestOffer(
  executor: Executor,
  install: MiseInstall,
  item: MiseItem,
  installed?: string,
): Promise<MiseOffer> {
  const age = item.options?.minimumReleaseAge;
  const candidate = await latest(executor, install, item.name, '0s');
  if (!candidate) {
    throw new Error('no latest release');
  }
  const target = age === '0s' ? candidate : await latest(executor, install, item.name, age);
  let versions: string[] | undefined;
  async function newer(release: string) {
    if (installed === undefined) {
      return true;
    }
    if (installed === release) {
      return false;
    }
    if (numericRelease(release) && numericRelease(installed)) {
      return compareNumeric(release, installed) > 0;
    }
    versions ??= await remote(executor, install, item, '0s');
    if (!versions.includes(installed) || !versions.includes(release)) {
      throw new Error('unknown release order');
    }
    return versions.indexOf(release) > versions.indexOf(installed);
  }
  const outdated = installed !== undefined && (await newer(candidate));
  const facts = { candidate, outdated };
  if (target && (await newer(target))) {
    return { ...facts, update: { status: 'eligible', target } };
  }
  if (installed && !outdated && (installed !== candidate || target === candidate)) {
    return { ...facts, update: { status: 'current' } };
  }
  return {
    ...facts,
    update: {
      status: 'held',
      reason: `mise minimum release age ${age ?? '(inherited)'} excludes ${candidate}`,
    },
  };
}

async function offer(
  executor: Executor,
  install: MiseInstall,
  item: MiseItem,
  installed?: string,
): Promise<MiseOffer> {
  const unknown: MiseOffer = {
    update: { status: 'unknown', reason: 'mise release lookup inconclusive' },
  };
  try {
    if (item.version === 'latest') {
      return await latestOffer(executor, install, item, installed);
    }
    const all = await remote(executor, install, item, '0s');
    const candidate = all.at(-1);
    if (!candidate || (installed !== undefined && !numericRelease(installed))) {
      return unknown;
    }
    const outdated = installed !== undefined && compareNumeric(candidate, installed) > 0;
    const facts = { candidate, outdated };
    const selector = item.version;
    if (selector && numericRelease(selector) && !followsMise(selector) && installed !== selector) {
      if (installed && compareNumeric(installed, selector) > 0) {
        return {
          ...facts,
          update: { status: 'held', reason: `refusing to downgrade ${installed} to ${selector}` },
        };
      }
      return {
        ...facts,
        update: all.includes(selector)
          ? { status: 'eligible', target: selector }
          : { status: 'held', reason: `mise does not list ${selector}` },
      };
    }
    if (!selector || !followsMise(selector)) {
      return {
        ...facts,
        update: outdated
          ? {
              status: 'held',
              reason: selector ? `pinned at ${selector}` : 'no version declared, install only',
            }
          : { status: 'current' },
      };
    }
    const age = item.options?.minimumReleaseAge;
    const allowed = age === '0s' ? all : await remote(executor, install, item, age);
    const matches = (v: string) => miseSatisfies(selector, v);
    const target = allowed.findLast(matches);
    const newest = all.findLast(matches);
    if (target && (!installed || compareNumeric(target, installed) > 0)) {
      return { ...facts, update: { status: 'eligible', target } };
    }
    // A project can install a patch that a fuzzy global request picks up despite the delay.
    if (newest && newest !== target && (!installed || compareNumeric(newest, installed) >= 0)) {
      return {
        ...facts,
        update: {
          status: 'held',
          reason: `mise minimum release age ${age ?? '(inherited)'} excludes ${newest}`,
        },
      };
    }
    if (installed && matches(installed) && !outdated) {
      return { ...facts, update: { status: 'current' } };
    }
    return {
      ...facts,
      update: {
        status: 'held',
        reason: !matches(candidate)
          ? `mise candidate ${candidate} is outside ${selector}`
          : `refusing to downgrade ${installed} to ${target}`,
      },
    };
  } catch {
    return unknown;
  }
}

/**
 * The mise adapter. It runs mise only from a known folder, from the root folder, with the
 * account's default mise folders, and writes only `handspike.toml`.
 */
export const miseAdapter = {
  manager: 'mise' as const,
  offer,
  /** Null when no mise is in a known folder. */
  async locate(executor: Executor): Promise<MiseInstall | null> {
    const launchers = miseLaunchers(executor.home);
    const folders = miseFolders(executor.home);
    const ran = await executor.run(
      '/bin/sh',
      ['-c', locateScript, 'sh', String(folders.length), ...folders, ...launchers],
      { env: { LC_ALL: 'C' }, timeoutMs: readTimeout },
    );
    const answer = ran?.code === 0 ? ran.stdout.trim() : undefined;
    if (answer === 'none') {
      return null;
    }
    const found = /^found (\d+) (yes|no)$/u.exec(answer ?? '');
    const launcher = found ? launchers[Number(found[1])] : undefined;
    if (!found || launcher === undefined) {
      throw new Error(
        answer === 'unknown'
          ? 'mise may be installed, but its installation could not be verified'
          : 'mise could not be located',
      );
    }
    return { launcher, writable: found[2] === 'yes' };
  },
  /** Every installed version of every tool, read offline, by `mise ls --installed --json`. */
  async installed(executor: Executor, install: MiseInstall): Promise<Map<string, string[]>> {
    const args = ['ls', '--installed', '--json'];
    const tools = parsed(listing, await readJson(executor, install, 'read', args), 'ls');
    return new Map(
      Object.entries(tools).map(([name, entries]) => [
        name,
        entries.filter((entry) => entry.installed).map((entry) => entry.version),
      ]),
    );
  },
  /**
   * What the global configuration asks for each tool, read offline from the root folder by
   * `mise config ls --json` and `mise ls --json`.
   */
  async configured(executor: Executor, install: MiseInstall): Promise<Map<string, MiseConfigured>> {
    const home = executor.home;
    const files = parsed(
      configList,
      await readJson(executor, install, 'read', ['config', 'ls', '--json']),
      'config ls',
    );
    const tools = parsed(
      listing,
      await readJson(executor, install, 'read', ['ls', '--json']),
      'ls',
    );
    const result = new Map<string, MiseConfigured>();
    const entry = (name: string) => {
      let found = result.get(name);
      if (found === undefined) {
        found = { files: [], source: null, requested: null, met: false };
        result.set(name, found);
      }
      return found;
    };
    for (const file of files) {
      for (const name of file.tools) {
        entry(name).files.push(homeRelative(file.path, home));
      }
    }
    for (const [name, entries] of Object.entries(tools)) {
      const requested = entries.filter((each) => each.source !== undefined);
      const source = requested[0]?.source?.path;
      if (source === undefined) {
        continue;
      }
      const configured = entry(name);
      configured.source = homeRelative(source, home);
      if (requested.length === 1 && requested[0]?.installed) {
        configured.resolved = requested[0].version;
      }
      if (configured.source === handspikeMiseFile) {
        configured.requested = requested[0]?.requested_version ?? null;
        configured.met = requested.length === 1 && requested[0]!.installed;
      }
    }
    return result;
  },
  /** The installed versions `mise prune` would remove, by tool, read offline. */
  async prunable(executor: Executor, install: MiseInstall): Promise<Map<string, string[]>> {
    const args = ['ls', '--prunable', '--json'];
    const tools = parsed(listing, await readJson(executor, install, 'read', args), 'ls');
    return new Map(
      Object.entries(tools).map(([name, entries]) => [name, entries.map((each) => each.version)]),
    );
  },
  /**
   * The tools a configuration asks for that mise reports an update for. It runs online: offline,
   * mise reports nothing outdated, so a check it cannot make rejects.
   */
  async outdated(executor: Executor, install: MiseInstall): Promise<Set<string>> {
    const tools = parsed(
      outdatedList,
      await readJson(executor, install, 'check', ['outdated', '--json']),
      'outdated',
    );
    return new Set(
      Object.entries(tools)
        .filter(([, tool]) => tool.current !== null)
        .map(([name]) => name),
    );
  },
  /**
   * Writes the tool into `handspike.toml` as declared, installing a version that meets it if none
   * does. Offline, an omitted version takes an installed tool under management at its version.
   */
  use(executor: Executor, install: MiseInstall, item: MiseItem, offline: boolean, pin = false) {
    const path = childPath(executor.home, '.config/mise/conf.d/handspike.toml');
    return change(executor, install, offline ? 'change-offline' : 'change', [
      'use',
      pin ? '--pin' : '--fuzzy',
      '--path',
      path,
      ...ageArgs(item.options?.minimumReleaseAge),
      toolArgument(item),
    ]);
  },
  /** Removes the tool's entry from `handspike.toml`, leaving its versions to `prune`. */
  unuse(executor: Executor, install: MiseInstall, item: MiseItem) {
    const path = childPath(executor.home, '.config/mise/conf.d/handspike.toml');
    return change(executor, install, 'change', ['unuse', '--no-prune', '--path', path, item.name]);
  },
  /** Removes the versions of the tool that no configuration mise tracks still needs. */
  prune: (executor: Executor, install: MiseInstall, item: MiseItem) =>
    change(executor, install, 'change', ['prune', '--tools', item.name]),
};

/**
 * Every installed tool with its versions, why it was installed, and, for a tool a global mise
 * file asks for, whether mise reports an update, with what the configuration says about each of
 * `names`. A reading that fails rejects, so it never stands for an empty inventory.
 */
export async function readMise(
  executor: Executor,
  names: readonly string[],
  items: readonly MiseItem[] = [],
  previous?: MiseObservation,
): Promise<MiseReading> {
  const install = await miseAdapter.locate(executor);
  if (install === null) {
    return { installed: false, writable: false, rows: [], tools: [] };
  }
  const installed = await miseAdapter.installed(executor, install);
  const configured = await miseAdapter.configured(executor, install);
  const asked = (name: string) => (configured.get(name)?.files.length ?? 0) > 0;
  const rows: MiseRow[] = [...installed].map(([name, versions]) => ({
    manager: 'mise',
    name,
    versions,
    reason: asked(name) ? 'direct' : 'unknown',
  }));
  const unselected: MiseRow[] = [];
  for (const row of rows) {
    const item = items.find((each) => each.name === row.name && each.state === 'present');
    const cached = previous?.rows.find((each) => each.name === row.name);
    const resolved = previous?.tools.find((each) => each.name === row.name)?.resolved;
    if (
      cached &&
      cached.update?.status !== 'unknown' &&
      cached.reason === row.reason &&
      JSON.stringify(cached.versions) === JSON.stringify(row.versions) &&
      (!item || resolved === configured.get(row.name)?.resolved)
    ) {
      if (cached.candidate !== undefined) {
        row.candidate = cached.candidate;
      }
      if (cached.outdated !== undefined) {
        row.outdated = cached.outdated;
      }
      if (cached.update) {
        row.update = cached.update;
      }
      continue;
    }
    if (item) {
      const current = currentMise(item.version, configured.get(row.name)?.resolved, row.versions);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one native lookup at a time.
      Object.assign(row, await offer(executor, install, item, current));
    } else if (row.reason === 'direct') {
      unselected.push(row);
    }
  }
  if (unselected.length) {
    const outdated = await miseAdapter.outdated(executor, install).catch(() => undefined);
    for (const row of unselected) {
      if (outdated) {
        row.outdated = outdated.has(row.name);
      } else {
        row.update = { status: 'unknown', reason: 'mise update lookup failed' };
      }
    }
  }
  const prunable = names.length ? await miseAdapter.prunable(executor, install) : new Map();
  return {
    installed: true,
    writable: install.writable,
    rows,
    tools: names.map((name) => ({
      name,
      ...(configured.get(name) ?? { files: [], source: null, requested: null, met: false }),
      prunable: prunable.get(name) ?? [],
    })),
  };
}
