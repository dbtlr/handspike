import type { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { declaredKey, keyFields } from '../settings/schema.js';
import type { DeclaredKey } from '../settings/schema.js';
import type { FileParts, FileEntry } from './files.js';
import { composeValue, isMap, scopedField, selectValue } from './values.js';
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
    for (const field of ['path', 'format', 'key', 'hold', 'value'] as const) {
      const choices = scopedField(list, (part) => part[field]);
      const path = ['keys', name, field];
      if (!choices.length) {
        throw new InvalidFleetFileError('layers/*/keys.yaml', [`${name} needs ${field}`]);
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
      throw new InvalidFleetFileError('layers/*/keys.yaml', [
        `${name}: ${key.error.issues.map((i) => i.message).join(', ')}`,
      ]);
    }
    const location = key.data;
    const { path } = location;
    const conflict = (why: string) =>
      new InvalidFleetFileError('layers/*/keys.yaml', [`${name} at ${path} ${why}`]);
    if (files.has(path)) {
      throw conflict('is also managed as a whole file, link or removal');
    }
    for (const [file, entry] of entries) {
      if ('link' in entry && path.startsWith(`${file}/`)) {
        throw conflict(`is under the declared link ${file}`);
      }
    }
    for (const [other, prior] of keys) {
      if (prior.path !== path) {
        continue;
      }
      if (prior.format !== location.format) {
        throw conflict(`uses a different format from ${other}`);
      }
      if (overlap(location.key, prior.key)) {
        throw conflict(`overlaps the key of ${other}`);
      }
    }
    keys.set(name, location);
  }
  return keys;
}

function overlap(a: string[], b: string[]) {
  return a.slice(0, Math.min(a.length, b.length)).every((name, i) => name === b[i]);
}
