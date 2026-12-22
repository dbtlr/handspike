import { isDeepStrictEqual } from 'node:util';

import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { compose } from '@handspike/engine/layers/compose.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import type { Placement, RequirementKind } from '@handspike/engine/layers/recipes.js';
import { dependencies } from '@handspike/engine/layers/scripts.js';
import type { Script } from '@handspike/engine/layers/scripts.js';
import { renderFiles } from '@handspike/engine/plan/files.js';

/**
 * What one Node's recipe comes to once every scope is composed and every variable substituted:
 * the declarations the Hub plans from and the text of each file it would write. Two checkouts
 * with the same effective recipe make the same plan, whichever scopes or variables they used.
 */
export type EffectiveRecipe = {
  host: unknown;
  grants: unknown;
  packages: unknown;
  jobs: unknown;
  keys: unknown;
  scripts: Record<string, Script>;
  entries: unknown;
  files: unknown;
  /**
   * What must succeed before each declaration, by `<kind> <target>`: `step api.clone`,
   * `file ~/bin/report`, `package apt:jq`, `job report-api` or `key ~/.app.json theme`. A step
   * waits for the producer of each output it takes and for what its references require.
   */
  requires: Record<string, string[]>;
  /** Where each script step is written, by step name. Steps placed from one text share a place. */
  writtenAt: Record<string, string>;
};

/** Maps become objects and object keys sort, so equal recipes serialize alike. */
function plain(value: unknown): unknown {
  if (value instanceof Map) {
    return plain(Object.fromEntries(value));
  }
  if (Array.isArray(value)) {
    return value.map(plain);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, field]) => [key, plain(field)]),
    );
  }
  return value;
}

/** Only a key's name is the writer's choice, so a key is named by the setting it manages. */
function requiresOf({ scripts, keys, entries, nativePlacements }: Composed) {
  const target = (kind: RequirementKind | 'job' | 'step', name: string) => {
    const key = kind === 'key' ? keys?.get(name) : undefined;
    return key === undefined ? `${kind} ${name}` : `key ${key.path} ${key.key.join('.')}`;
  };
  const requires: Record<string, string[]> = {};
  for (const step of scripts.values()) {
    requires[target('step', step.name)] = [
      ...dependencies(step).map((input) => target('step', input.step)),
      ...(step.prerequisites ?? []).map((name) => target('step', name)),
      ...(step.packagePrerequisites ?? []).map((name) => target('package', name)),
      ...(step.nativePrerequisites ?? []).map((need) => target(need.kind, need.step)),
    ];
  }
  const add = (id: string, placement: Placement) => {
    requires[id] = placement.requires.map(({ kind, step }) => target(kind ?? 'step', step));
  };
  for (const [path, placement] of nativePlacements?.files ?? []) {
    add(target('link' in (entries.get(path) ?? {}) ? 'link' : 'file', path), placement);
  }
  for (const [name, placement] of nativePlacements?.keys ?? []) {
    add(target('key', name), placement);
  }
  for (const [name, placement] of nativePlacements?.jobs ?? []) {
    add(target('job', name), placement);
  }
  return requires;
}

/**
 * Every top-level part of a composed configuration is named here, so one the recipe format gains
 * fails the type check until the effective recipe carries it, or this says why it does not. A kind
 * added inside `nativePlacements` does not fail it: add that to `requiresOf`.
 */
function checkFieldsGraded(composed: Composed) {
  const {
    host: _host,
    grants: _grants,
    packages: _packages,
    jobs: _jobs,
    keys: _keys,
    scripts: _scripts,
    entries: _entries,
    // `requires` and `writtenAt` carry these.
    placements: _placements,
    nativePlacements: _nativePlacements,
    // `files` holds the text these come to.
    files: _files,
    data: _data,
    recipeFiles: _recipeFiles,
    // How the writer arranged the scopes, which is free.
    repo: _repo,
    layers: _layers,
    variables: _variables,
    origins: _origins,
    ...unhandled
  } = composed;
  unhandled satisfies Record<PropertyKey, never>;
}

function writtenAt({ scripts, placements, origins }: Composed): Record<string, string> {
  const scopesOf = (...path: string[]) =>
    origins.find((origin) => isDeepStrictEqual(origin.path, path))?.scopes;
  return Object.fromEntries(
    [...scripts.keys()].map((name) => {
      const placement = placements.get(name);
      if (placement !== undefined) {
        const scopes = placement.uses.at(-1)?.recipeScopes ?? [];
        return [name, `recipes.yaml ${placement.at} in ${scopes.join(', ')}`];
      }
      const own = scopesOf('scripts', name);
      if (own !== undefined) {
        return [name, `scripts.yaml ${name} in ${own.join(', ')}`];
      }
      // A repeat places `<repeat>.<entry>.<step>`.
      const [repeat = '', , step] = name.split('.');
      const scopes = scopesOf('repeats', repeat) ?? [];
      return [name, `repeats.yaml ${repeat}.steps.${step} in ${scopes.join(', ')}`];
    }),
  );
}

/**
 * The effective recipe of every Node in a checkout, by Node name. It throws the Hub's own
 * error for a declaration the Hub would refuse.
 */
export async function effectiveRecipes(checkout: string): Promise<Record<string, EffectiveRecipe>> {
  const fleet = await loadFleet(checkout);
  const recipes: Record<string, EffectiveRecipe> = {};
  for (const host of fleet.hosts) {
    const composed = await compose(checkout, host);
    checkFieldsGraded(composed);
    const files = (await renderFiles(composed)).map(({ path, content, executable }) => ({
      path,
      content,
      executable,
    }));
    recipes[host.name] = plain({
      host,
      grants: composed.grants,
      packages: composed.packages,
      jobs: composed.jobs,
      keys: composed.keys,
      scripts: composed.scripts,
      entries: composed.entries,
      files,
      requires: requiresOf(composed),
      writtenAt: writtenAt(composed),
    }) as EffectiveRecipe;
  }
  return recipes;
}
