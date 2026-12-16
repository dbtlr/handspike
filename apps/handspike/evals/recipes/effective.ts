import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { compose } from '@handspike/engine/layers/compose.js';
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
  scripts: unknown;
  entries: unknown;
  files: unknown;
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

/**
 * The effective recipe of every Node in a checkout, by Node name. It throws the Hub's own
 * error for a declaration the Hub would refuse.
 */
export async function effectiveRecipes(checkout: string): Promise<Record<string, EffectiveRecipe>> {
  const fleet = await loadFleet(checkout);
  const recipes: Record<string, EffectiveRecipe> = {};
  for (const host of fleet.hosts) {
    const composed = await compose(checkout, host);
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
    }) as EffectiveRecipe;
  }
  return recipes;
}
