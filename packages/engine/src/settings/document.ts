import { parse } from 'smol-toml';
import { parseDocument } from 'yaml';

import { sha256 } from '../capture/files.js';
import { isTable } from '../capture/home.js';
import { destinationChanged, resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import type { Edit } from './hold.js';
import { readJson, editJson } from './json.js';
import type { KeyLocation } from './schema.js';
import { newline } from './splice.js';
import { editToml } from './toml.js';
import { stableJson } from './values.js';
import type { Json } from './values.js';
import { editYaml } from './yaml.js';

type Format = KeyLocation['format'];

export function parseSettings(text: string | null, format: Format): Json {
  if (!text?.trim()) {
    return {};
  }
  let data: unknown;
  try {
    if (format === 'json') {
      data = readJson(text);
    } else if (format === 'yaml') {
      const doc = parseDocument(text, { stringKeys: true });
      if (doc.errors.length || doc.warnings.length) {
        throw new Error('invalid document');
      }
      data = doc.contents === null ? {} : doc.toJS({ maxAliasCount: 0 });
    } else {
      data = parse(text);
    }
  } catch {
    throw new Error(`invalid or ambiguous ${format} document`);
  }
  if (!isTable(data)) {
    throw new Error(`${format} needs a table of keys`);
  }
  return data;
}

export async function readSettingsFile(executor: Executor, location: KeyLocation) {
  const path = resolvePath(executor, location.path);
  const info = await executor.stat(path);
  if (info && info.type !== 'file') {
    throw new Error(`a ${info.type} is at ${location.path}, not a file`);
  }
  const bytes = info ? await executor.readFile(path) : null;
  if (info && bytes === null) {
    throw destinationChanged(path);
  }
  const expected = bytes !== null && info ? { sha256: sha256(bytes), mode: info.mode } : null;
  const text =
    bytes === null ? '' : new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes);
  return { text, data: parseSettings(text, location.format), expected };
}

// Compute the expected data independently of the source spans. Refuse the edit
// before backup if parsing the proposed text would change anything else.
function edited(node: unknown, [part, ...rest]: Edit['key'], value: unknown): unknown {
  if (part === undefined) {
    return value;
  }
  if (typeof part === 'number' && Array.isArray(node)) {
    const items = [...node];
    if (value === undefined) {
      items.splice(part, 1);
    } else {
      items[part] = value;
    }
    return items;
  }
  if (typeof part !== 'string') {
    throw new Error('expected a map key');
  }
  const entries = new Map(Object.entries(isTable(node) ? node : {}));
  const next = edited(entries.get(part), rest, value);
  if (next === undefined) {
    entries.delete(part);
  } else {
    entries.set(part, next);
  }
  return Object.fromEntries(entries);
}

// Insert a missing branch as one member. In TOML this also keeps its parent
// representable as an empty inline table when its final leaf is withdrawn.
function atExistingParent(data: unknown, edit: Edit): Edit {
  if (edit.value === undefined) {
    return edit;
  }
  let node = data;
  for (const [index, name] of edit.key.entries()) {
    if (typeof name !== 'string' || !isTable(node)) {
      break;
    }
    if (!Object.hasOwn(node, name)) {
      const key = [...edit.key];
      let value = edit.value;
      while (key.length > index + 1) {
        value = { [key.pop()!]: value };
      }
      return { key, value };
    }
    node = node[name];
  }
  return edit;
}

export function editSettings(file: { text: string; data: Json }, format: Format, edits: Edit[]) {
  const { text } = file;
  let expected: unknown = file.data;
  let result = text;
  if (format === 'yaml' && parseDocument(text).contents === null) {
    result += `${text && !text.endsWith('\n') ? newline(text) : ''}{}${newline(text)}`;
  }
  if (format === 'json' && !text.trim()) {
    result = `{}${newline(text)}`;
  }
  const update = { json: editJson, yaml: editYaml, toml: editToml }[format];
  for (const edit of edits) {
    result = update(result, atExistingParent(expected, edit));
    expected = edited(expected, edit.key, edit.value);
  }
  const actual = parseSettings(result, format);
  if (stableJson(expected) !== stableJson(actual)) {
    throw new Error('the edit would change other settings');
  }
  return result;
}
