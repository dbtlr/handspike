import { InvalidFleetFileError } from '../fleet/repo.js';
import type { DeclaredKey } from '../settings/schema.js';
import type { FileEntry, FileParts } from './files.js';
import { keyConflict } from './keys.js';
import { placedAt } from './recipes.js';
import type { Placement, PlacedFile, PlacedKey } from './recipes.js';

// The files, links and shared settings that recipe uses place join the ones `files.yaml`,
// `files/` and `keys.yaml` declare, under the same rules. A conflict names both sources.

/** A file a recipe writes: its content, and the use and declaration in `recipes.yaml` it comes from. */
export type RecipeFile = { content: string; at: string };

/** Why each file and key a recipe placed is in the plan: by destination, and by key name. */
export type NativePlacements = {
  files: ReadonlyMap<string, Placement>;
  keys: ReadonlyMap<string, Placement>;
};

const invalid = (problem: string) => new InvalidFleetFileError('recipes.yaml', [problem]);

/**
 * Adds the placed files and keys to the composed `entries` and `keys`. Refuses a destination
 * that a scope also declares, a path under a declared link, and a key that conflicts with a
 * whole file, a link or another key.
 */
export function addRecipeNatives(
  parts: FileParts,
  entries: ReadonlyMap<string, FileEntry>,
  keys: ReadonlyMap<string, DeclaredKey>,
  placed: { files: ReadonlyMap<string, PlacedFile>; keys: ReadonlyMap<string, PlacedKey> },
) {
  const origin = (path: string) => {
    const recipe = placed.files.get(path);
    return recipe
      ? placedAt(recipe.placement)
      : (parts.get(path) ?? []).map(({ scope }) => `layers/${scope}`).join(' and ');
  };
  const merged = new Map(entries);
  for (const [path, { entry, placement }] of placed.files) {
    if (parts.has(path)) {
      throw invalid(
        `${path} is declared in ${(parts.get(path) ?? []).map(({ scope }) => `layers/${scope}`).join(' and ')} and by ${placedAt(placement)}. Declare it in one place`,
      );
    }
    merged.set(path, entry);
  }
  // A copy or rendered data under `files/` has no entry, so its path comes from `parts`.
  for (const path of new Set([...parts.keys(), ...merged.keys()])) {
    for (let end = path.indexOf('/', 2); end !== -1; end = path.indexOf('/', end + 1)) {
      const parent = path.slice(0, end);
      const link = merged.get(parent);
      if (link && 'link' in link && (placed.files.has(path) || placed.files.has(parent))) {
        throw invalid(
          `${path}, from ${origin(path)}, is under the declared link ${parent}, from ${origin(parent)}`,
        );
      }
    }
  }
  const recipeEntries = new Map([...placed.files].map(([path, { entry }]) => [path, entry]));
  for (const [name, key] of keys) {
    const conflict = keyConflict(
      name,
      key,
      new Map(),
      (path) => placed.files.has(path),
      recipeEntries,
    );
    if (conflict !== undefined) {
      const [, file] =
        [...placed.files].find(([path]) => key.path === path || key.path.startsWith(`${path}/`)) ??
        [];
      throw invalid(`${conflict}, from ${file ? placedAt(file.placement) : 'a recipe'}`);
    }
  }
  const allKeys = new Map(keys);
  for (const [name, { key, placement }] of placed.keys) {
    const source = `recipes.yaml: ${placedAt(placement)}`;
    if (allKeys.has(name)) {
      throw new InvalidFleetFileError(source, [
        `${name} is also a key in keys.yaml. Rename one of them`,
      ]);
    }
    const conflict = keyConflict(
      name,
      key,
      allKeys,
      (path) => parts.has(path) || placed.files.has(path),
      merged,
    );
    if (conflict !== undefined) {
      throw new InvalidFleetFileError(source, [conflict]);
    }
    allKeys.set(name, key);
  }
  return {
    entries: merged,
    keys: allKeys,
    recipeFiles: new Map(
      [...placed.files].flatMap(([path, { content, placement }]) =>
        content === undefined ? [] : [[path, { content, at: placedAt(placement) }] as const],
      ),
    ),
    nativePlacements: {
      files: new Map([...placed.files].map(([path, { placement }]) => [path, placement])),
      keys: new Map([...placed.keys].map(([name, { placement }]) => [name, placement])),
    },
  };
}
