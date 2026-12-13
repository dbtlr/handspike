import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

import { childPath, declaredPath } from '../executor/path.js';
import { readSource, sourceInfo } from '../fleet/disk.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import type { Host } from '../fleet/schema.js';
import { requestedFileMode } from '../formulas/files.js';

/**
 * The layers a host composes, in order, later winning. These are hq's layers, which ADR-0005
 * replaces (see docs/decisions/README.md).
 */
export function layerNames(host: Host): string[] {
  return ['base', `os-${host.os}`, ...host.roles.map((r) => `role-${r}`), `host-${host.name}`];
}

/** A non-YAML file a layer supplies under `files/`, copied as it is. */
export type LayerFile = {
  layer: string;
  /** Path inside the layer, with `/` separators: `files/.config/tmux/tmux.conf`. */
  path: string;
  /** Absolute path on the controller. */
  source: string;
};

export type Composed = {
  /** The repository the layers were read from, on the controller. */
  repo: string;
  host: Host;
  layers: { name: string; present: boolean }[];
  /** Every YAML document, keyed by its path in the layer without `.yaml`, merged across layers. */
  data: Record<string, unknown>;
  /** Every other file, keyed by its path in the layer. A later layer's file replaces an earlier one. */
  files: Map<string, LayerFile>;
  /** Effective files.yaml entries, keyed by home-relative destination. */
  entries: Map<string, Entry>;
};

/**
 * Under `files/`, `<name>.toml.yaml` and `<name>.json.yaml` are data that merges across layers and is
 * written as TOML or JSON. Any other file there, YAML included, is copied as it is.
 */
export function renderedFormat(path: string): 'toml' | 'json' | null {
  const match = /\.(toml|json)\.yaml$/.exec(path);
  return match === null ? null : (match[1] as 'toml' | 'json');
}

/**
 * Why handspike refuses a layer path, or null when it reads it. A layer holds `files/` and optional `files.yaml`. The
 * documents and folders of the tool formulas ADR-0047 removed from the core, such as
 * `packages.yaml` or `shell/`, are refused rather than ignored, so a declaration nothing carries
 * out is never taken as applied. So is `workspaces.yaml`, whose root no capture reads any more.
 */
function unreadPath(path: string): string | null {
  if (path === 'files.yaml' || path.startsWith('files/')) {
    return null;
  }
  if (path === 'workspaces.yaml') {
    return 'handspike no longer reads a workspace root, so nothing carries out this document: remove it (ADR-0047)';
  }
  return 'handspike reads only files/ and files.yaml in a layer (ADR-0047)';
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

type ListEntry = { remove: string } | { value: unknown };

/** Each pair of leading exclamation marks stands for one literal. An extra one requests removal. */
function listEntry(value: unknown): ListEntry {
  if (typeof value !== 'string' || !value.startsWith('!')) {
    return { value };
  }
  let count = 1;
  while (value[count] === '!') {
    count++;
  }
  const text = value.slice(Math.ceil(count / 2));
  return count % 2 === 1 ? { remove: text } : { value: text };
}

const isNamed = (item: unknown): item is Json & { name: string } =>
  isObject(item) && typeof item.name === 'string';

function mergeLists(base: unknown[], over: unknown[]): unknown[] {
  // Only the incoming scope carries syntax. Inherited strings are already decoded.
  const entries = over.map(listEntry);
  const added = entries.flatMap((entry) => ('value' in entry ? [entry.value] : []));
  if ((base.length > 0 && base.every(isNamed)) || (added.length > 0 && added.every(isNamed))) {
    const merged = new Map<string, unknown>();
    for (const item of base) {
      if (isObject(item)) {
        merged.set(item.name as string, item);
      }
    }
    for (const entry of entries) {
      if ('remove' in entry) {
        merged.delete(entry.remove);
      } else if (isObject(entry.value)) {
        const name = entry.value.name as string;
        merged.set(name, mergeValue(merged.get(name), entry.value));
      }
    }
    return [...merged.values()];
  }
  const removals = new Set(entries.flatMap((entry) => ('remove' in entry ? [entry.remove] : [])));
  const additions = added.map((item) => mergeValue(undefined, item));
  const result: unknown[] = [];
  for (const value of [...base, ...additions]) {
    if (typeof value === 'string' && removals.has(value)) {
      continue;
    }
    if (!result.some((r) => JSON.stringify(r) === JSON.stringify(value))) {
      result.push(value);
    }
  }
  return result;
}

/** Maps deep-merge, lists union (`!name` removes), scalars are replaced by the later layer (the merge rule ADR-0005 keeps for scopes). */
export function mergeValue(base: unknown, over: unknown): unknown {
  if (over === undefined) {
    return base;
  }
  if (isObject(over)) {
    const prior = isObject(base) ? base : {};
    const merged: Json = { ...prior, ...over };
    for (const [key, value] of Object.entries(over)) {
      merged[key] = mergeValue(prior[key], value);
    }
    return merged;
  }
  if (Array.isArray(base) && Array.isArray(over)) {
    return mergeLists(base, over);
  }
  if (Array.isArray(over)) {
    return mergeLists([], over);
  }
  return over;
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

const entrySchema = z.union([
  z.strictObject({
    mode: z
      .string()
      .regex(/^0[0-7]{3}$/)
      .transform((text) => Number.parseInt(text, 8)),
  }),
  z.strictObject({ link: z.string().transform(declaredPath) }),
  z.strictObject({ state: z.literal('absent') }),
]);
type Entry = z.infer<typeof entrySchema>;

function declarations(value: unknown) {
  const entries = new Map<string, Entry>();
  if (!isObject(value)) {
    throw new Error('expected a map of destinations to declarations');
  }
  for (const [key, entry] of Object.entries(value)) {
    const path = declaredPath(key);
    if (!path.startsWith('~/')) {
      throw new Error(`${key} must name an entry under ~/`);
    }
    if (entries.has(path)) {
      throw new Error(`${path} is declared twice`);
    }
    const parsed = entrySchema.safeParse(entry);
    if (!parsed.success) {
      throw new Error(`${path} needs one of mode (quoted octal), link (a path), or state: absent`);
    }
    if ('mode' in parsed.data) {
      const checked = requestedFileMode.safeParse(parsed.data.mode);
      if (!checked.success) {
        throw new Error(`${path}: ${checked.error.issues[0]?.message}`);
      }
    }
    entries.set(path, parsed.data);
  }
  return entries;
}

/** A child observed through the old link cannot safely be applied through the new one. */
function checkLinkAncestors(path: string, entries: ReadonlyMap<string, Entry>) {
  for (let end = path.indexOf('/', 2); end !== -1; end = path.indexOf('/', end + 1)) {
    const parent = path.slice(0, end);
    const entry = entries.get(parent);
    if (entry && 'link' in entry) {
      const target = childPath(entry.link, path.slice(end + 1));
      const remedy = target.startsWith('~/')
        ? `declare ${target} directly`
        : `the target is ${target}, so remove the nested declaration or use a home-relative destination`;
      throw new InvalidFleetFileError('layers/*/files.yaml', [
        `${path} is under the declared link ${parent}; ${remedy}`,
      ]);
    }
  }
}

/** Loads and merges every layer a host composes. Layers that do not exist are skipped. */
export async function compose(repo: string, host: Host): Promise<Composed> {
  const data: Json = {};
  const files = new Map<string, LayerFile>();
  const layers = [];
  const effective = new Map<string, Entry>();
  const destinations = new Set<string>();
  sourceInfo(repo, join(repo, 'layers'));
  for (const name of layerNames(host)) {
    const dir = join(repo, 'layers', name);
    const present = sourceInfo(repo, dir)?.isDirectory() ?? false;
    layers.push({ name, present });
    if (!present) {
      continue;
    }
    const supplied = new Set<string>();
    let entries = new Map<string, Entry>();
    for (const source of await walk(repo, dir)) {
      const path = relative(dir, source).split(sep).join('/');
      const unread = unreadPath(path);
      if (unread !== null) {
        throw new InvalidFleetFileError(`layers/${name}/${path}`, [unread]);
      }
      if (path.startsWith('files/')) {
        const key = renderedFormat(path) === null ? path : path.slice(0, -'.yaml'.length);
        supplied.add(key);
      }
      if (path.endsWith('.yaml') && (!path.startsWith('files/') || renderedFormat(path) !== null)) {
        let parsed: unknown;
        try {
          parsed = parse((await readSource(repo, source)).bytes.toString('utf8')) ?? {};
          if (path === 'files.yaml') {
            entries = declarations(parsed);
            continue;
          }
        } catch (error) {
          if (error instanceof InvalidFleetFileError) {
            throw error;
          }
          throw new InvalidFleetFileError(`layers/${name}/${path}`, [
            error instanceof Error ? error.message : 'not valid YAML',
          ]);
        }
        const key = path.slice(0, -'.yaml'.length);
        data[key] = mergeValue(data[key], parsed);
      } else {
        files.set(path, { layer: name, path, source });
      }
    }
    // A new source keeps inherited permissions but supersedes a link or absence.
    for (const key of supplied) {
      const path = childPath('~', key.slice('files/'.length));
      destinations.add(path);
      const prior = effective.get(path);
      if (prior && !('mode' in prior)) {
        effective.delete(path);
      }
    }
    for (const [path, entry] of entries) {
      const key = `files/${path.slice(2)}`;
      if (!('mode' in entry)) {
        if (supplied.has(key)) {
          throw new InvalidFleetFileError(`layers/${name}/files.yaml`, [
            `${path} also has content in this scope`,
          ]);
        }
        files.delete(key);
        delete data[key];
      } else if (!files.has(key) && !Object.hasOwn(data, key)) {
        throw new InvalidFleetFileError(`layers/${name}/files.yaml`, [
          `${path} has a mode but no file content`,
        ]);
      }
      destinations.add(path);
      effective.set(path, entry);
    }
  }
  for (const path of destinations) {
    checkLinkAncestors(path, effective);
  }
  return { repo, host, layers, data, files, entries: effective };
}
