import { writeFileSync } from 'node:fs';

import type { RunOptions, RunResult } from '../executor/executor.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { aptGetPrefix, aptTools, dpkgFormat, inspectScript } from './apt.js';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const refused = (stderr: string): RunResult => ({ code: 100, stdout: '', stderr });

/** apt-get's arguments with each `-o <option>=<value>` pair taken out into `options`. */
function aptArguments(args: readonly string[]) {
  const options = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const [option, value] = args[i] === '-o' ? (args[i + 1]?.split('=') ?? []) : [];
    if (option !== undefined && value !== undefined) {
      options.set(option, value);
      i++;
    } else {
      rest.push(args[i]!);
    }
  }
  return { options, rest };
}

/** One package dpkg knows, under its name for the native architecture or `name:arch`. */
type Known = {
  architecture: string;
  version: string;
  status:
    | 'installed'
    | 'config-files'
    | 'half-installed'
    | 'unpacked'
    | 'half-configured'
    | 'triggers-awaited'
    | 'triggers-pending';
  want: 'install' | 'hold' | 'deinstall';
  /** dpkg wants the package unpacked again before anything else, as after a failed unpack. */
  reinstall?: boolean;
  mark: 'manual' | 'auto';
};

/** What `apt-get -s` prints before its plan, as apt 3.0 does for an account other than root. */
const simulationNote = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
      Keep also in mind that locking is deactivated,
      so don't depend on the relevance to the real current situation!
Reading package lists...
Building dependency tree...
Reading state information...
`;

/**
 * For tests: a Debian 13 Node on arm64 whose apt programs answer as apt 3.0 and dpkg 1.22 do, in
 * the shapes the rig's Debian guest printed, keeping what is installed. The test changes `state`
 * by hand to stand for changes made outside Handspike. `sudo` runs apt-get only with the prefix
 * every change uses; `state.password` stands for sudo asking for a password, which it reports as
 * the discovery helper does, by failing.
 */
export function scriptedApt() {
  const state = {
    present: true,
    native: 'arm64',
    /** By name: bare for the native architecture or `all`, else `name:arch`. */
    packages: new Map<string, Known>([
      [
        'dpkg',
        {
          architecture: 'arm64',
          version: '1.22.22',
          status: 'installed',
          want: 'install',
          mark: 'manual',
        },
      ],
    ]),
    /** The index's candidate for each package it offers. */
    index: new Map<string, string>(),
    /** When the index was last refreshed, in seconds, or null when the Node has none. */
    refreshed: 1_797_378_520 as number | null,
    interrupted: false,
    /** The other packages apt removes with each, as reverse dependencies. */
    dependents: new Map<string, string[]>(),
    /** The package apt installs in place of each when it removes it, for one that depends on either. */
    replacements: new Map<string, string>(),
    /** Packages apt refuses to plan the removal of, such as a protected one. */
    protectedPackages: new Set<string>(),
    /**
     * The other packages apt changes with a version, by `<name>=<version>`, each with the version
     * it moves to, as a dependency of that version makes it.
     */
    moves: new Map<string, ReadonlyMap<string, string>>(),
    /** Installed packages of which the index offers another build under the same version. */
    rebuilt: new Set<string>(),
    /** Installs that apt can only complete by removing another package. */
    conflicts: new Set<string>(),
    /** apt's configuration sets `APT::Get::Purge "true";`, so a removal purges. */
    purge: false,
    /** A source of the index cannot be reached, so a refresh keeps its old lists. */
    unreachable: false,
    /**
     * sudo asks the password helper for a password for apt-get, as when no rule grants it without
     * one, and runs the helper the run gives it.
     */
    password: false,
    /** The account may run every command as root without a password, as sudo's rules list it. */
    passwordless: false,
    /** The version a refresh makes the index offer, by package. */
    published: new Map<string, string>(),
    /** What another program does on the Node while a refresh runs. */
    onRefresh: undefined as (() => void) | undefined,
    fail: new Map<string, RunResult | undefined>(),
    /** Every program run, as `<program> <args>`, with sudo's prefix left out. */
    runs: [] as string[],
    /** The options each sudo run had. */
    sudoOptions: [] as (RunOptions | undefined)[],
  };
  const listed = (pick: (name: string, known: Known) => boolean) =>
    [...state.packages]
      .filter(([name, known]) => pick(name, known))
      .map(([name]) => `${name}\n`)
      .join('');
  const installed = (name: string) => state.packages.get(name)?.status === 'installed';
  /** Adds an installed package: `name` bare for the native architecture or `name:arch`. */
  const install = (name: string, version: string, fields: Partial<Known> = {}): void => {
    state.packages.set(name, {
      architecture: name.includes(':') ? name.split(':')[1]! : state.native,
      version,
      status: 'installed',
      want: 'install',
      mark: 'manual',
      ...fields,
    });
  };
  const dpkgQuery: ScriptedProgram = (args) => {
    const key = `dpkg-query ${args.join(' ')}`;
    state.runs.push(key);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    if (args.join(' ') !== `-W -f ${dpkgFormat}`) {
      throw new Error(`unscripted ${key}`);
    }
    return ok(
      [...state.packages]
        .map(([name, known]) => {
          const base = name.split(':')[0];
          return `${base}\t${known.architecture}\t${known.version}\t${known.want}\t${known.reinstall ? 'reinstreq' : 'ok'}\t${known.status}\n`;
        })
        .join(''),
    );
  };
  const aptMark: ScriptedProgram = (args) => {
    const key = `apt-mark ${args.join(' ')}`;
    state.runs.push(key);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    const mark = { showmanual: 'manual', showauto: 'auto' }[args.join(' ')];
    if (mark === undefined) {
      throw new Error(`unscripted ${key}`);
    }
    return ok(listed((name, known) => installed(name) && known.mark === mark));
  };
  const aptCache: ScriptedProgram = (args) => {
    const key = `apt-cache ${args.join(' ')}`;
    state.runs.push(key);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    const [verb, ...names] = args;
    if (verb !== 'policy') {
      throw new Error(`unscripted ${key}`);
    }
    return ok(
      names
        .map((name) => {
          const version = installed(name) ? state.packages.get(name)!.version : '(none)';
          const offered = state.refreshed === null ? undefined : state.index.get(name);
          const candidate = offered ?? (installed(name) ? version : '(none)');
          return `${name}:\n  Installed: ${version}\n  Candidate: ${candidate}\n  Version table:\n`;
        })
        .join(''),
    );
  };
  /**
   * The packages apt takes `name` for: the one of that name or, when none has it and
   * `APT::Cmd::Pattern-Only` is not set, every one whose name matches it as a regular expression.
   */
  const named = (name: string, known: Iterable<string>, patternOnly: boolean) => {
    const all = [...new Set(known)];
    if (all.includes(name)) {
      return [name];
    }
    return patternOnly ? [] : all.filter((each) => new RegExp(name, 'u').test(each));
  };
  /**
   * What apt changes with the first of these operands, or undefined when apt refuses another one:
   * a version that is neither the one it moves to nor, for a package that stays, the installed
   * one, or `name-` for a package that would be installed or that the index does not offer.
   * Naming the installed version of a rebuilt package selects the index's build.
   */
  const movesWith = ([requested = '', ...constraints]: readonly string[]) => {
    const [name = '', target = state.index.get(name)] = requested.split('=');
    const moves = new Map(state.moves.get(`${name}=${target}`));
    return constraints.every((constraint) => {
      if (constraint.endsWith('-')) {
        const excluded = constraint.slice(0, -1);
        return state.index.has(excluded) && !moves.has(excluded);
      }
      const [peer = '', version] = constraint.split('=');
      if (state.rebuilt.has(peer) && version === state.packages.get(peer)?.version) {
        moves.set(peer, version!);
      }
      return version === (moves.get(peer) ?? state.packages.get(peer)?.version);
    })
      ? moves
      : undefined;
  };
  /** The packages a removal of `name` takes with it, or undefined when apt refuses. */
  const removal = (name: string, patternOnly: boolean) => {
    const targets = named(name, state.packages.keys(), patternOnly);
    if (targets.length === 0 || targets.some((each) => state.protectedPackages.has(each))) {
      return undefined;
    }
    const removed = targets.flatMap((each) => [each, ...(state.dependents.get(each) ?? [])]);
    return [...new Set(removed)].filter((each) => {
      const status = state.packages.get(each)?.status;
      return status !== undefined && status !== 'config-files';
    });
  };
  /** Whether a run with these options purges: an option given overrides apt's configuration. */
  const purges = (options: ReadonlyMap<string, string>) =>
    (options.get('APT::Get::Purge') ?? String(state.purge)) === 'true';
  const aptGet: ScriptedProgram = (args) => {
    const { options, rest } = aptArguments(args);
    // The key leaves out apt's options, as the key of a change leaves out sudo's prefix.
    const key = `apt-get ${rest.join(' ')}`;
    state.runs.push(key);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    const [flag, verb, name = ''] = rest;
    if (flag === '-s' && verb === 'install') {
      const operands = rest.slice(2).filter((arg) => !arg.startsWith('-'));
      const [pkg = '', target = state.index.get(pkg)] = operands[0]!.split('=');
      const moves = movesWith(operands);
      if (moves === undefined) {
        return refused('E: Unable to correct problems, you have held broken packages.\n');
      }
      return ok(
        `${simulationNote}${[[pkg, target] as const, ...moves]
          .map(([each, version]) => {
            const from = installed(each) ? `[${state.packages.get(each)!.version}] ` : '';
            return `Inst ${each} ${from}(${version} localhost [${state.native}])\n`;
          })
          .join('')}`,
      );
    }
    if (flag !== '-s' || verb !== 'remove' || rest.length !== 3) {
      throw new Error(`unscripted ${key}`);
    }
    const removed = removal(name, options.get('APT::Cmd::Pattern-Only') === 'true');
    if (removed === undefined) {
      return refused(
        'E: Error, pkgProblemResolver::Resolve generated breaks, this may be caused by held packages.\n',
      );
    }
    return ok(
      `${simulationNote}${state.replacements.has(name) ? `Inst ${state.replacements.get(name)!} (${state.index.get(state.replacements.get(name)!)!} localhost [${state.native}])\n` : ''}${removed.map((each) => `${purges(options) ? 'Purg' : 'Remv'} ${each} [${state.packages.get(each)!.version}]\n`).join('')}`,
    );
  };
  /** One change: apt-get's arguments after sudo's prefix, and the options the whole run sets. */
  const change = (args: readonly string[], options: ReadonlyMap<string, string>): RunResult => {
    const patternOnly = options.get('APT::Cmd::Pattern-Only') === 'true';
    const [verb, ...rest] = args;
    const operands = rest.filter((arg) => !arg.startsWith('-'));
    const [name = '', target] = (operands[0] ?? '').split('=');
    const flags = rest.filter((arg) => arg.startsWith('-') && arg !== '--trivial-only').join(' ');
    if (state.interrupted && verb !== 'update') {
      return refused(
        "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.\n",
      );
    }
    if (verb === 'update' && (rest.length === 0 || args.join(' ') === 'update --error-on=any')) {
      if (state.unreachable) {
        const failed =
          'Some index files failed to download. They have been ignored, or old ones used instead.\n';
        return args.includes('--error-on=any')
          ? refused(`E: ${failed}`)
          : { code: 0, stdout: '', stderr: `W: ${failed}` };
      }
      state.refreshed = (state.refreshed ?? 1_797_378_520) + 60;
      state.onRefresh?.();
      for (const [each, version] of state.published) {
        state.index.set(each, version);
      }
      return ok();
    }
    const known = state.packages.get(name);
    if (known?.want === 'hold') {
      return refused(
        'E: Held packages were changed and -y was used without --allow-change-held-packages.\n',
      );
    }
    if (verb === 'install' && (flags === '--no-remove' || flags === '--only-upgrade --no-remove')) {
      const moves = movesWith(operands);
      if (moves === undefined) {
        return refused('E: Unmet dependencies');
      }
      if (state.conflicts.has(name)) {
        return refused('E: Packages need to be removed but remove is disabled.\n');
      }
      const offered = state.refreshed === null ? new Map<string, string>() : state.index;
      const targets = named(name, [...offered.keys(), ...state.packages.keys()], patternOnly);
      if (targets.length === 0) {
        return refused(`E: Unable to locate package ${name}\n`);
      }
      for (const each of targets) {
        const candidate = offered.get(each);
        if (target !== undefined && candidate !== target) {
          return refused('Version not found');
        }
        const present = state.packages.get(each);
        if (flags === '--only-upgrade --no-remove') {
          if (present?.status === 'installed' && candidate !== undefined) {
            present.version = candidate;
          }
        } else if (candidate === undefined) {
          return refused(`E: Unable to locate package ${name}\n`);
        } else if (present?.status !== 'installed') {
          state.packages.set(each, {
            architecture: each.includes(':') ? each.split(':')[1]! : state.native,
            version: candidate,
            status: 'installed',
            want: 'install',
            mark: 'manual',
          });
        }
      }
      for (const [each, version] of moves) {
        const { mark } = state.packages.get(each) ?? { mark: 'auto' };
        install(each, version, { mark });
      }
      return ok();
    }
    if (verb === 'remove' && flags === '') {
      const removed = removal(name, patternOnly);
      if (removed === undefined) {
        return refused('E: Error, pkgProblemResolver::Resolve generated breaks.\n');
      }
      for (const each of removed) {
        if (purges(options)) {
          state.packages.delete(each);
        } else {
          state.packages.set(each, {
            ...state.packages.get(each)!,
            status: 'config-files',
            want: 'deinstall',
          });
        }
      }
      return ok();
    }
    throw new Error(`unscripted apt-get ${args.join(' ')}`);
  };
  const sudo: ScriptedProgram = (args, options) => {
    if (args.join(' ') === '-k -n -ll') {
      return state.passwordless
        ? ok(
            '\nSudoers entry:\n    RunAsUsers: ALL\n    Options: !authenticate\n    Commands:\n\tALL\n',
          )
        : { code: 1, stdout: '', stderr: 'sudo: a password is required\n' };
    }
    const prefix = aptGetPrefix.join(' ');
    if (args.slice(0, aptGetPrefix.length).join(' ') !== prefix) {
      throw new Error(`unscripted sudo ${args.join(' ')}`);
    }
    const rest = args.slice(aptGetPrefix.length);
    const key = `sudo apt-get ${rest.join(' ')}`;
    state.runs.push(key);
    state.sudoOptions.push(options);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    if (state.password) {
      // sudo -A runs the password helper it is given, and fails when the helper gives none. The
      // discovery helper marks that it was asked beside itself.
      const helper = options?.env?.SUDO_ASKPASS;
      if (helper !== undefined) {
        writeFileSync(`${helper}.requested`, '');
      }
      return { code: 1, stdout: '', stderr: 'sudo: a password is required\n' };
    }
    return change(rest, aptArguments(args.slice(args.indexOf(aptTools.aptGet) + 1)).options);
  };
  const sh: ScriptedProgram = (args) => {
    if (
      args[1] !== inspectScript ||
      args.slice(3).join(' ') !== Object.values(aptTools).join(' ')
    ) {
      throw new Error('unexpected shell script');
    }
    state.runs.push('inspect');
    if (!state.present) {
      return ok('absent\n');
    }
    return ok(
      `present ${state.interrupted ? 'yes' : 'no'} ${state.refreshed === null ? 'none' : String(state.refreshed)}\n`,
    );
  };
  const programs: Record<string, ScriptedProgram> = {
    '/bin/sh': sh,
    [aptTools.dpkgQuery]: dpkgQuery,
    [aptTools.aptMark]: aptMark,
    [aptTools.aptCache]: aptCache,
    [aptTools.aptGet]: aptGet,
    '/usr/bin/sudo': sudo,
    'apt-get': () => {
      throw new Error('apt-get on PATH must never run');
    },
    sudo: () => {
      throw new Error('sudo on PATH must never run');
    },
  };
  /** The changes run through sudo since the last call, as `apt-get <args>`. */
  const changesSince = (() => {
    let seen = 0;
    return () => {
      const runs = state.runs.slice(seen);
      seen = state.runs.length;
      return runs.filter((run) => run.startsWith('sudo ')).map((run) => run.slice('sudo '.length));
    };
  })();
  return { state, programs, install, changesSince };
}
