import { writeFileSync } from 'node:fs';

import type { RunOptions, RunResult } from '../executor/executor.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { aptGetPrefix, aptTools, dpkgFormat, inspectScript } from './apt.js';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const refused = (stderr: string): RunResult => ({ code: 100, stdout: '', stderr });

/** One package dpkg knows, under its name for the native architecture or `name:arch`. */
type Known = {
  architecture: string;
  version: string;
  status: 'installed' | 'config-files';
  want: 'install' | 'hold' | 'deinstall';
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
    /** Packages apt refuses to plan the removal of, such as a protected one. */
    protectedPackages: new Set<string>(),
    /** Installs that apt can only complete by removing another package. */
    conflicts: new Set<string>(),
    /**
     * sudo asks the password helper for a password for apt-get, as when no rule grants it without
     * one, and runs the helper the run gives it.
     */
    password: false,
    /** The version a refresh makes the index offer, by package. */
    published: new Map<string, string>(),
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
          return `${base}\t${known.architecture}\t${known.version}\t${known.want}\t${known.status}\n`;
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
  /** The packages a removal of `name` takes with it, or undefined when apt refuses. */
  const removal = (name: string) =>
    state.protectedPackages.has(name)
      ? undefined
      : [name, ...(state.dependents.get(name) ?? [])].filter(installed);
  const aptGet: ScriptedProgram = (args) => {
    const key = `apt-get ${args.join(' ')}`;
    state.runs.push(key);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    const [flag, verb, name = ''] = args;
    if (flag !== '-s' || verb !== 'remove' || args.length !== 3) {
      throw new Error(`unscripted ${key}`);
    }
    const removed = removal(name);
    if (removed === undefined) {
      return refused(
        'E: Error, pkgProblemResolver::Resolve generated breaks, this may be caused by held packages.\n',
      );
    }
    return ok(
      `${simulationNote}${removed.map((each) => `Remv ${each} [${state.packages.get(each)!.version}]\n`).join('')}`,
    );
  };
  const change = (args: readonly string[]): RunResult => {
    const [verb, ...rest] = args;
    const name = rest.at(-1) ?? '';
    const options = rest.slice(0, -1).join(' ');
    if (state.interrupted && verb !== 'update') {
      return refused(
        "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.\n",
      );
    }
    if (verb === 'update' && rest.length === 0) {
      state.refreshed = (state.refreshed ?? 1_797_378_520) + 60;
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
    if (
      verb === 'install' &&
      (options === '--no-remove' || options === '--only-upgrade --no-remove')
    ) {
      if (state.conflicts.has(name)) {
        return refused('E: Packages need to be removed but remove is disabled.\n');
      }
      const candidate = state.refreshed === null ? undefined : state.index.get(name);
      if (options === '--only-upgrade --no-remove') {
        if (known?.status === 'installed' && candidate !== undefined) {
          known.version = candidate;
        }
        return ok();
      }
      if (candidate === undefined) {
        return refused(`E: Unable to locate package ${name}\n`);
      }
      if (known?.status !== 'installed') {
        state.packages.set(name, {
          architecture: name.includes(':') ? name.split(':')[1]! : state.native,
          version: candidate,
          status: 'installed',
          want: 'install',
          mark: 'manual',
        });
      }
      return ok();
    }
    if (verb === 'remove' && options === '') {
      const removed = removal(name);
      if (removed === undefined) {
        return refused('E: Error, pkgProblemResolver::Resolve generated breaks.\n');
      }
      for (const each of removed) {
        state.packages.set(each, {
          ...state.packages.get(each)!,
          status: 'config-files',
          want: 'deinstall',
        });
      }
      return ok();
    }
    throw new Error(`unscripted apt-get ${args.join(' ')}`);
  };
  const sudo: ScriptedProgram = (args, options) => {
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
    return change(rest);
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
