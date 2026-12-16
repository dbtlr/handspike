import type { RunResult } from '../executor/executor.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { locateScript, runScript } from './mise.js';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

/** A global mise file other than `handspike.toml`, home-relative, and whether it outranks it. */
type OtherFile = { path: string; above: boolean; tools: Map<string, string> };

/**
 * For tests: a `/bin/sh` that answers the mise adapter's locate script and runs a scripted mise
 * 2026.12.7 through its run script, keeping what is installed and what each global file asks for,
 * in the JSON shapes the real mise prints. The test changes `state` by hand to stand for changes
 * made outside handspike.
 */
export function scriptedMise(home: string) {
  const handspikePath = `${home}/.config/mise/conf.d/handspike.toml`;
  const state = {
    located: 'found 0 yes',
    /** Installed versions by tool, oldest first. */
    installed: new Map<string, string[]>(),
    /** What `handspike.toml` asks for, by tool. */
    handspike: new Map<string, string>(),
    others: [] as OtherFile[],
    /** Tools with an update; mise reports them only when a global file asks for them. */
    outdated: new Set<string>(),
    /** The version an install or an upgrade puts in place. */
    release: '9.0.0',
    releases: undefined as string[] | undefined,
    fail: new Map<string, RunResult | undefined>(),
    /** Every mise run as `<mode> <args>`. */
    runs: [] as string[],
    /** Registry aliases: `use` writes the tool under the name each maps to, as `nodejs` to `node`. */
    aliases: new Map<string, string>(),
  };
  /** The installed version a request resolves to, or undefined. */
  const resolve = (request: string, versions: readonly string[]) =>
    request === 'latest'
      ? versions.at(-1)
      : versions.findLast((v) => v === request || v.startsWith(`${request}.`));
  /** The files that ask for each tool, highest precedence first, with what each asks for. */
  const askers = (name: string) => {
    const files: { path: string; request: string }[] = [];
    const add = (path: string, tools: Map<string, string>) => {
      const request = tools.get(name);
      if (request !== undefined) {
        files.push({ path, request });
      }
    };
    for (const file of state.others.filter((f) => f.above)) {
      add(`${home}/${file.path}`, file.tools);
    }
    add(handspikePath, state.handspike);
    for (const file of state.others.filter((f) => !f.above)) {
      add(`${home}/${file.path}`, file.tools);
    }
    return files;
  };
  const tools = () =>
    new Set([
      ...state.installed.keys(),
      ...state.handspike.keys(),
      ...state.others.flatMap((f) => [...f.tools.keys()]),
    ]);
  const entry = (name: string, version: string, source?: { path: string; request: string }) => {
    const installed = state.installed.get(name)?.includes(version) ?? false;
    return {
      version,
      ...(source ? { requested_version: source.request } : {}),
      install_path: `${home}/.local/share/mise/installs/${name}/${version}`,
      ...(source ? { source: { type: 'mise.toml', path: source.path } } : {}),
      installed,
      active: source !== undefined && installed,
    };
  };
  const listing = (name: string) => {
    const versions = state.installed.get(name) ?? [];
    const [winner] = askers(name);
    const resolved = winner ? resolve(winner.request, versions) : undefined;
    const rows = versions.filter((v) => v !== resolved).map((v) => entry(name, v));
    if (winner) {
      rows.push(entry(name, resolved ?? winner.request, winner));
    }
    return rows;
  };
  const prunable = (name: string) => {
    const versions = state.installed.get(name) ?? [];
    const kept = new Set(askers(name).map((a) => resolve(a.request, versions)));
    return versions.filter((v) => !kept.has(v));
  };
  const record = (pick: (name: string) => unknown[]) =>
    Object.fromEntries(
      [...tools()]
        .toSorted()
        .map((name) => [name, pick(name)] as const)
        .filter(([, rows]) => rows.length > 0),
    );
  const install = (name: string, version: string) => {
    const versions = state.installed.get(name) ?? [];
    state.installed.set(name, [...versions, version]);
  };
  const mise = (mode: string, args: readonly string[]): RunResult | undefined => {
    const key = args.join(' ');
    state.runs.push(`${mode} ${key}`);
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    switch (key) {
      case 'ls --installed --json': {
        return ok(JSON.stringify(record((name) => listing(name).filter((row) => row.installed))));
      }
      case 'ls --json': {
        return ok(JSON.stringify(record(listing)));
      }
      case 'ls --prunable --json': {
        return ok(JSON.stringify(record((name) => prunable(name).map((v) => entry(name, v)))));
      }
      case 'config ls --json': {
        const files = [
          ...state.others
            .filter((f) => f.above)
            .map((f) => [`${home}/${f.path}`, f.tools] as const),
          [handspikePath, state.handspike] as const,
          ...state.others
            .filter((f) => !f.above)
            .map((f) => [`${home}/${f.path}`, f.tools] as const),
        ];
        return ok(
          JSON.stringify(
            files.map(([path, asked]) => ({ path, tools: [...asked.keys()], override: false })),
          ),
        );
      }
      case 'outdated --json': {
        if (mode !== 'check') {
          return ok('{}');
        }
        return ok(
          JSON.stringify(
            Object.fromEntries(
              [...state.outdated]
                .filter((name) => askers(name).length > 0)
                .map((name) => [
                  name,
                  { name, current: state.installed.get(name)?.at(-1) ?? null, latest: '99' },
                ]),
            ),
          ),
        );
      }
    }
    if (args[0] === 'ls-remote' || args[0] === 'latest') {
      const tool = args.at(-1)!;
      const known = state.installed.get(tool) ?? [];
      const versions =
        state.releases ??
        (known.length
          ? [...known, ...(state.outdated.has(tool) ? [state.release] : [])]
          : [tool === 'node' || tool === 'nodejs' ? '22.0.0' : state.release]);
      if (args[0] === 'latest') {
        return ok(versions.at(-1));
      }
      return ok(JSON.stringify(versions.map((version) => ({ version }))));
    }
    const [verb] = args;
    const name = args.at(-1) ?? '';
    if (
      verb === 'use' &&
      (args[1] === '--fuzzy' || args[1] === '--pin') &&
      args[2] === '--path' &&
      args[3] === handspikePath
    ) {
      const at = name.indexOf('@', name.startsWith('@') ? 1 : 0);
      const declared = at === -1 ? name : name.slice(0, at);
      const tool = state.aliases.get(declared) ?? declared;
      const request = at === -1 ? 'latest' : name.slice(at + 1);
      const versions = state.installed.get(tool) ?? [];
      if (resolve(request, versions) === undefined) {
        if (mode === 'change-offline') {
          return { code: 1, stdout: '', stderr: 'no versions found' };
        }
        install(
          tool,
          args[1] === '--pin'
            ? request
            : request === 'latest'
              ? state.release
              : `${request}.0.0`.split('.').slice(0, 3).join('.'),
        );
      }
      state.handspike.set(tool, request);
      return ok();
    }
    if (verb === 'unuse' && args.join(' ') === `unuse --no-prune --path ${handspikePath} ${name}`) {
      state.handspike.delete(name);
      return ok();
    }
    if (verb === 'prune' && args[1] === '--tools') {
      const remove = new Set(prunable(name));
      state.installed.set(
        name,
        (state.installed.get(name) ?? []).filter((v) => !remove.has(v)),
      );
      if (state.installed.get(name)?.length === 0) {
        state.installed.delete(name);
      }
      return ok();
    }
    throw new Error(`unscripted mise ${key}`);
  };
  const sh: ScriptedProgram = (args) => {
    if (args[1] === locateScript) {
      return ok(`${state.located}\n`);
    }
    if (args[1] === runScript) {
      const [mode = '', , ...rest] = args.slice(3);
      return mise(mode, rest);
    }
    throw new Error('unexpected shell script');
  };
  /** The mise runs since the last call that change something. */
  const writesSince = (() => {
    let seen = 0;
    return () => {
      const runs = state.runs.slice(seen);
      seen = state.runs.length;
      return runs.filter((run) => run.startsWith('change'));
    };
  })();
  return { state, sh, writesSince, handspikePath };
}
