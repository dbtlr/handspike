import type { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { declaredKey, keyFields } from '../settings/schema.js';
import type { DeclaredKey } from '../settings/schema.js';
import type { FileParts, FileEntry } from './files.js';
import { composeValue, isMap, scopedField, scopeFiles, selectValue } from './values.js';
import type { Origin, Scoped } from './values.js';
import { substituteScalar } from './variables.js';
import type { Variables } from './variables.js';

const partial = keyFields.partial();
export type KeyParts = Map<string, Scoped<z.infer<typeof partial>>[]>;

export function addKeys(parts: KeyParts, scope: string, raw: unknown) {
  if (!isMap(raw)) {
    throw new Error('expected a map of names to keys');
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!name || !isMap(value)) {
      throw new Error('each key needs a name and a declaration');
    }
    if (typeof value.path === 'string') {
      value.path = declaredPath(value.path);
    }
    const part = partial.safeParse(value);
    if (!part.success) {
      throw new Error(
        `${name}: ${part.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ')}`,
      );
    }
    const list = parts.get(name) ?? [];
    list.push({ scope, value: part.data });
    parts.set(name, list);
  }
}

export function composeKeys(
  parts: KeyParts,
  variables: Variables,
  origins: Origin[],
  files: FileParts,
  entries: ReadonlyMap<string, FileEntry>,
) {
  const keys = new Map<string, DeclaredKey>();
  for (const [name, list] of parts) {
    const selected: Record<string, unknown> = {};
    const declaredIn = scopeFiles(
      list.map(({ scope }) => scope),
      'keys.yaml',
    );
    for (const field of ['path', 'format', 'key', 'hold', 'value'] as const) {
      const choices = scopedField(list, (part) => part[field]);
      const path = ['keys', name, field];
      if (!choices.length) {
        throw new InvalidFleetFileError(declaredIn, [`${name} needs ${field}`]);
      }
      selected[field] =
        field === 'value'
          ? composeValue(choices, path, origins, (text, scope, fieldPath) =>
              substituteScalar(
                text,
                variables,
                `layers/${scope}/keys.yaml ${fieldPath.slice(1).join('.')}`,
              ),
            )
          : selectValue(choices, path, origins);
    }
    const key = declaredKey.safeParse(selected);
    if (!key.success) {
      throw new InvalidFleetFileError(declaredIn, [
        `${name}: ${key.error.issues.map((i) => i.message).join(', ')}`,
      ]);
    }
    const conflict = keyConflict(name, key.data, keys, (path) => files.has(path), entries);
    if (conflict !== undefined) {
      throw new InvalidFleetFileError(declaredIn, [conflict]);
    }
    keys.set(name, key.data);
  }
  return keys;
}

/**
 * Why the key `name` cannot join `keys`, or undefined when it can: its file is managed whole, it is
 * under a declared link, or another key in its file uses another format or overlaps it.
 */
export function keyConflict(
  name: string,
  location: DeclaredKey,
  keys: ReadonlyMap<string, DeclaredKey>,
  wholeFile: (path: string) => boolean,
  entries: ReadonlyMap<string, FileEntry>,
): string | undefined {
  const { path } = location;
  if (wholeFile(path)) {
    return `${name} at ${path} is also managed as a whole file, link or removal`;
  }
  for (const [file, entry] of entries) {
    if ('link' in entry && path.startsWith(`${file}/`)) {
      return `${name} at ${path} is under the declared link ${file}`;
    }
  }
  for (const [other, prior] of keys) {
    if (prior.path !== path) {
      continue;
    }
    if (prior.format !== location.format) {
      return `${name} at ${path} uses a different format from ${other}`;
    }
    if (overlap(location.key, prior.key)) {
      return `${name} at ${path} overlaps the key of ${other}`;
    }
  }
  return undefined;
}

function overlap(a: string[], b: string[]) {
  return a.slice(0, Math.min(a.length, b.length)).every((name, i) => name === b[i]);
}
