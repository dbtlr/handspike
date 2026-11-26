import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { parse, stringify } from 'smol-toml';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Sets one dotted key, creating the tables on the way and leaving every sibling alone. */
export function setKey(target: Json, key: string[], value: unknown): void {
  let node = target;
  for (const part of key.slice(0, -1)) {
    if (!isObject(node[part])) {
      node[part] = {};
    }
    node = node[part] as Json;
  }
  const last = key.at(-1);
  if (last !== undefined) {
    node[last] = value;
  }
}

/**
 * A declared value with every string that starts with `~/` made absolute. Capture records home
 * paths as `~/…`, so the plan compares them as declared, and tools such as Codex's
 * `desktop.git-worktree-root` need the absolute path.
 */
export function expandHome(value: unknown, home: string): unknown {
  if (typeof value === 'string') {
    return value.startsWith('~/') ? `${home}/${value.slice(2)}` : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => expandHome(v, home));
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandHome(v, home)]));
  }
  return value;
}

/** The file's text with the declared keys set. JSON keeps two-space indentation; TOML is re-serialized. */
export async function mergedSettings(
  path: string,
  format: 'json' | 'toml',
  set: { key: string[]; value: unknown }[],
  home: string,
): Promise<{ before: string | null; after: string }> {
  const before = existsSync(path) ? await readFile(path, 'utf8') : null;
  const data = (
    before === null || before.trim() === ''
      ? {}
      : format === 'json'
        ? JSON.parse(before)
        : parse(before)
  ) as Json;
  for (const { key, value } of set) {
    setKey(data, key, expandHome(value, home));
  }
  return {
    before,
    after: format === 'json' ? `${JSON.stringify(data, null, 2)}\n` : `${stringify(data)}\n`,
  };
}
