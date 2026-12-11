import { statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { parse } from 'yaml';

import { isDir } from '../fleet/disk.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import type { Host } from '../fleet/schema.js';
import { document, workspacesSchema } from '../plan/schemas.js';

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
 * Why handspike refuses a layer path, or null when it reads it. A layer holds only `files/`, and the
 * `workspaces` document, whose root the capture scope still carries until capture is reshaped. The
 * documents and folders of the tool formulas ADR-0047 removed from the core, such as
 * `packages.yaml` or `shell/`, are refused rather than ignored, so a declaration nothing carries
 * out is never taken as applied.
 */
function unreadPath(path: string): string | null {
  if (path.startsWith('files/') || path === 'workspaces.yaml') {
    return null;
  }
  return 'handspike reads only files/ and workspaces.yaml in a layer (ADR-0047)';
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A list whose entries are all objects carrying a `name` merges by name; any other list merges as a set. */
const isNamedList = (list: unknown[]): boolean =>
  list.length > 0 && list.every((i) => isObject(i) && typeof i.name === 'string');

function mergeLists(base: unknown[], over: unknown[]): unknown[] {
  if (isNamedList(base) || isNamedList(over)) {
    const merged = new Map<string, unknown>();
    for (const item of base) {
      if (isObject(item)) {
        merged.set(item.name as string, item);
      }
    }
    for (const item of over) {
      if (typeof item === 'string' && item.startsWith('!')) {
        merged.delete(item.slice(1));
      } else if (isObject(item)) {
        const name = item.name as string;
        const prior = merged.get(name);
        merged.set(name, isObject(prior) ? mergeValue(prior, item) : item);
      }
    }
    return [...merged.values()];
  }
  const removals = new Set(
    over
      .filter((i): i is string => typeof i === 'string' && i.startsWith('!'))
      .map((i) => i.slice(1)),
  );
  const result: unknown[] = [];
  for (const item of [...base, ...over]) {
    if (typeof item === 'string' && item.startsWith('!')) {
      continue;
    }
    if (typeof item === 'string' && removals.has(item)) {
      continue;
    }
    if (!result.some((r) => JSON.stringify(r) === JSON.stringify(item))) {
      result.push(item);
    }
  }
  return result;
}

/** Maps deep-merge, lists union (`!name` removes), scalars are replaced by the later layer (the merge rule ADR-0005 keeps for scopes). */
export function mergeValue(base: unknown, over: unknown): unknown {
  if (over === undefined) {
    return base;
  }
  if (isObject(base) && isObject(over)) {
    const merged: Json = { ...base };
    for (const [key, value] of Object.entries(over)) {
      merged[key] = mergeValue(base[key], value);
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

async function walk(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(dir)).toSorted()) {
    if (name === '.DS_Store' || name === '.gitkeep' || name === 'README.md') {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      found.push(...(await walk(path)));
    } else {
      found.push(path);
    }
  }
  return found;
}

/** Loads and merges every layer a host composes. Layers that do not exist are skipped. */
export async function compose(repo: string, host: Host): Promise<Composed> {
  const data: Json = {};
  const files = new Map<string, LayerFile>();
  const layers = [];
  for (const name of layerNames(host)) {
    const dir = join(repo, 'layers', name);
    const present = isDir(dir);
    layers.push({ name, present });
    if (!present) {
      continue;
    }
    for (const source of await walk(dir)) {
      const path = relative(dir, source).split(sep).join('/');
      const unread = unreadPath(path);
      if (unread !== null) {
        throw new InvalidFleetFileError(`layers/${name}/${path}`, [unread]);
      }
      if (path.endsWith('.yaml') && (!path.startsWith('files/') || renderedFormat(path) !== null)) {
        let parsed: unknown;
        try {
          parsed = parse(await readFile(source, 'utf8')) ?? {};
        } catch (error) {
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
  }
  // Checked here, as no planner reads it, so a document that still declares repos is refused.
  document(data, 'workspaces', workspacesSchema);
  return { repo, host, layers, data, files };
}
