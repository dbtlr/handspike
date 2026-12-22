import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { sourceInfo } from '../fleet/disk.js';
import { InvalidFleetFileError, rejectRoles } from '../fleet/repo.js';
import { grantList } from '../fleet/schema.js';
import type { Host, GrantName } from '../fleet/schema.js';
import { jobDocument } from '../jobs/schema.js';
import type { Job } from '../jobs/schema.js';
import { addFiles, composeFiles, fileDeclarations } from './files.js';
import type { FileParts, FileEntry, Content, Declaration, LayerFile } from './files.js';
import { addKeys, composeKeys } from './keys.js';
import type { KeyParts } from './keys.js';
import { addRecipeJobs, addRecipeNatives } from './natives.js';
import type { NativePlacements, RecipeFile } from './natives.js';
import { composePackages, packageDocument } from './packages.js';
import type { PackageDocument } from './packages.js';
import { readDocument } from './read.js';
import { addRecipes, composeRecipes } from './recipes.js';
import type { Placement, RecipeParts } from './recipes.js';
import { addRepeats, composeRepeats } from './repeats.js';
import type { RepeatParts } from './repeats.js';
import { composeScripts, scriptDeclarations } from './scripts.js';
import type { Script, ScriptParts } from './scripts.js';
import { selectValue } from './values.js';
import type { Origin, Scoped } from './values.js';
import { checkVariables, composeVariables } from './variables.js';
import type { Variables } from './variables.js';

// Lexical order stabilizes list union. Tags have equal precedence.
export function layerNames(host: Host): string[] {
  const tags = [...new Set(host.tags)].toSorted();
  return ['base', `os-${host.os}`, ...tags.map((tag) => `tag-${tag}`), `host-${host.name}`];
}

// Requests must check the grants before planning, including for a Node with no report.
export async function composeGrants(
  repo: string,
  host: Host,
  origins: Origin[] = [],
): Promise<GrantName[]> {
  const choices: Scoped<boolean>[] = [];
  sourceInfo(repo, join(repo, 'layers'));
  for (const scope of layerNames(host)) {
    const folder = join(repo, 'layers', scope);
    sourceInfo(repo, folder);
    const source = join(folder, 'grants.yaml');
    const grants = sourceInfo(repo, source)
      ? await readDocument(repo, source, (value: unknown = []) => {
          const parsed = grantList.safeParse(value);
          if (!parsed.success) {
            throw new Error('expected a list containing only apply or "!apply", never both');
          }
          return parsed.data;
        })
      : [];
    if (scope === `host-${host.name}`) {
      grants.push(...host.grants);
      if (!grantList.safeParse(grants).success) {
        throw new InvalidFleetFileError(`layers/${scope}/grants.yaml`, [
          `apply cannot be both given and removed here and in fleet/hosts/${host.name}.yaml`,
        ]);
      }
    }
    if (grants.length) {
      choices.push({ scope, value: grants.includes('apply') });
    }
  }
  return choices.length && selectValue(choices, ['grants', 'apply'], origins) ? ['apply'] : [];
}

/** The variables the Node's scopes compose, without reading anything else the scopes declare. */
export async function composeNodeVariables(repo: string, host: Host): Promise<Variables> {
  const parts: Scoped<unknown>[] = [];
  sourceInfo(repo, join(repo, 'layers'));
  for (const scope of layerNames(host)) {
    const folder = join(repo, 'layers', scope);
    sourceInfo(repo, folder);
    const source = join(folder, 'variables.yaml');
    if (sourceInfo(repo, source)) {
      parts.push({ scope, value: await readDocument(repo, source, checkVariables) });
    }
  }
  return composeVariables(parts, []);
}

export type Composed = {
  /** The Hub checkout used for this composition. */
  repo: string;
  host: Host;
  variables: Variables;
  jobs?: Map<string, Job>;
  packages?: ReturnType<typeof composePackages>;
  keys?: ReturnType<typeof composeKeys>;
  grants: GrantName[];
  origins: Origin[];
  scripts: Map<string, Script>;
  layers: { name: string; present: boolean }[];
  /** Composed rendered data, keyed by source path without the final `.yaml`. */
  data: Record<string, unknown>;
  /** Plain files and templates, keyed by source path within the scope. */
  files: Map<string, LayerFile>;
  /** Effective files.yaml entries, keyed by home-relative destination. */
  entries: Map<string, FileEntry>;
  /** Why each step that `recipes.yaml` places is in the plan, by step name. */
  placements: ReadonlyMap<string, Placement>;
  /** The content of each file a recipe writes, by home-relative destination. Its entry is in `entries`. */
  recipeFiles?: ReadonlyMap<string, RecipeFile>;
  /** Why each file and key that `recipes.yaml` places is in the plan. */
  nativePlacements?: NativePlacements;
};

/**
 * Under `files/`, `<name>.toml.yaml` and `<name>.json.yaml` are data that merges across layers and is
 * written as TOML or JSON. Other files are plain text, optionally marked as templates.
 */
export function renderedFormat(path: string): 'toml' | 'json' | null {
  const match = /\.(toml|json)\.yaml$/.exec(path);
  return match === null ? null : (match[1] as 'toml' | 'json');
}

// Refuse documents that no primitive carries out.
function unreadPath(path: string): string {
  return path === 'workspaces.yaml'
    ? 'handspike no longer reads a workspace root, so nothing carries out this document: remove it'
    : 'a scope can hold files/, files.yaml, keys.yaml, jobs.yaml, packages.yaml, recipes.yaml, repeats.yaml, scripts.yaml, variables.yaml and grants.yaml';
}

async function walk(repo: string, dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(dir)).toSorted()) {
    const path = join(dir, name);
    const info = sourceInfo(repo, path);
    if (name === '.DS_Store' || name === '.gitkeep' || name === 'README.md') {
      continue;
    }
    if (info?.isDirectory()) {
      found.push(...(await walk(repo, path)));
    } else {
      found.push(path);
    }
  }
  return found;
}

/** Read the Node's scopes, then expand references in the effective declarations. */
export async function compose(repo: string, host: Host): Promise<Composed> {
  const origins: Origin[] = [];
  const variableMaps: Scoped<unknown>[] = [];
  const jobParts = new Map<string, Scoped<Job>[]>();
  const packageParts: Scoped<PackageDocument>[] = [];
  const keyParts: KeyParts = new Map();
  const parts: FileParts = new Map();
  const scriptParts: ScriptParts = new Map();
  const repeatParts: RepeatParts = new Map();
  const recipeParts: RecipeParts = { definitions: new Map(), uses: new Map() };
  const layers = [];
  sourceInfo(repo, join(repo, 'layers'));
  await rejectRoles(repo);
  for (const name of layerNames(host)) {
    const dir = join(repo, 'layers', name);
    const present = sourceInfo(repo, dir)?.isDirectory() ?? false;
    layers.push({ name, present });
    if (!present) {
      continue;
    }
    const supplied = new Map<string, Content>();
    let entries = new Map<string, Declaration>();
    for (const source of await walk(repo, dir)) {
      const path = relative(dir, source).split(sep).join('/');
      if (path === 'grants.yaml') {
        continue;
      }
      if (path === 'variables.yaml') {
        const value = await readDocument(repo, source, checkVariables);
        variableMaps.push({ scope: name, value });
      } else if (path === 'scripts.yaml') {
        for (const step of await readDocument(repo, source, (raw) =>
          scriptDeclarations(raw ?? {}),
        )) {
          const choices = scriptParts.get(step.name) ?? [];
          choices.push({ scope: name, value: step.value });
          scriptParts.set(step.name, choices);
        }
      } else if (path === 'recipes.yaml') {
        await readDocument(repo, source, (raw) => addRecipes(recipeParts, name, raw ?? {}));
      } else if (path === 'repeats.yaml') {
        await readDocument(repo, source, (raw) => addRepeats(repeatParts, name, raw ?? {}));
      } else if (path === 'jobs.yaml') {
        const jobs = await readDocument(repo, source, (raw) => jobDocument.parse(raw ?? {}));
        for (const [id, value] of Object.entries(jobs)) {
          const choices = jobParts.get(id) ?? [];
          choices.push({ scope: name, value });
          jobParts.set(id, choices);
        }
      } else if (path === 'packages.yaml') {
        const value = await readDocument(repo, source, (raw) => packageDocument.parse(raw ?? {}));
        packageParts.push({ scope: name, value });
      } else if (path === 'keys.yaml') {
        await readDocument(repo, source, (raw) => addKeys(keyParts, name, raw ?? {}));
      } else if (path === 'files.yaml') {
        entries = await readDocument(repo, source, (raw) => fileDeclarations(raw ?? {}));
      } else if (path.startsWith('files/')) {
        const rendered = renderedFormat(path) !== null;
        const key = rendered ? path.slice(0, -'.yaml'.length) : path;
        if (supplied.has(key)) {
          throw new InvalidFleetFileError(`layers/${name}/${path}`, [
            `${key} is both copied and rendered. Declare it one way`,
          ]);
        }
        supplied.set(
          key,
          rendered
            ? { data: await readDocument(repo, source, (raw) => raw ?? {}) }
            : { copy: { layer: name, path, source } },
        );
      } else {
        throw new InvalidFleetFileError(`layers/${name}/${path}`, [unreadPath(path)]);
      }
    }
    addFiles(parts, name, entries, supplied);
  }
  const grants = await composeGrants(repo, host, origins);
  const variables = composeVariables(variableMaps, origins);
  const composed = await composeFiles(repo, parts, variables, origins);
  const recipes = composeRecipes(recipeParts, variables, origins);
  const packages =
    packageParts.length || recipes.packages.size
      ? composePackages(packageParts, origins, recipes.packages)
      : undefined;
  if (packages) {
    for (const name of ['packages.homebrew', 'packages.xcode', 'packages.mise']) {
      if (scriptParts.has(name) || recipes.steps.has(name)) {
        throw new InvalidFleetFileError(scriptParts.has(name) ? 'scripts.yaml' : 'recipes.yaml', [
          `${name} conflicts with package setup. Use setup in packages.yaml to replace that step`,
        ]);
      }
    }
  }
  const jobs = addRecipeJobs(
    jobParts.size
      ? new Map(
          [...jobParts.keys()]
            .toSorted()
            .map((id) => [id, selectValue(jobParts.get(id)!, ['jobs', id], origins)]),
        )
      : undefined,
    jobParts,
    recipes.jobs,
  );
  const natives = addRecipeNatives(
    parts,
    composed.entries,
    composeKeys(keyParts, variables, origins, parts, composed.entries),
    recipes,
  );
  return {
    repo,
    host,
    grants,
    layers,
    ...(jobs.size ? { jobs } : {}),
    ...(packages ? { packages } : {}),
    scripts: composeScripts(scriptParts, variables, origins, {
      repeats: composeRepeats(repeatParts, variables, origins),
      recipes: recipes.steps,
      placements: recipes.placements,
    }),
    ...composed,
    entries: natives.entries,
    origins,
    placements: recipes.placements,
    variables,
    keys: natives.keys,
    ...(natives.recipeFiles.size ? { recipeFiles: natives.recipeFiles } : {}),
    ...(recipes.files.size || recipes.keys.size || recipes.jobs.size
      ? { nativePlacements: natives.nativePlacements }
      : {}),
  };
}
