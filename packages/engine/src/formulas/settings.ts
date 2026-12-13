import { parse, stringify } from 'smol-toml';
import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { homeRelative, isTable } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { destinationChanged, resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import type { Drift, Formula, FormulaContext } from '../formula/formula.js';

type Json = Record<string, unknown>;
/** A value as the data JSON holds: a date as its text, no undefined member, no prototype. */
function asData(value: unknown): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(asData);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .map(([name, member]) => [name, asData(member)]),
    );
  }
  return value;
}

/** JSON with object keys sorted, so two values that differ only in key order write the same text. */
function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      return v.map(sort);
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .toSorted()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

/**
 * Equal as data, the one rule the formulas' checks and the planner share: key order and an
 * object's prototype do not matter, absent equals null, and a date is its ISO text
 * (`toISOString`), so two dates differ and a date is not an empty table. A date a TOML file
 * writes in another form, such as one with an offset or a local time, is not equal to that text.
 */
export const sameValue = (a: unknown, b: unknown): boolean =>
  stableJson(asData(a)) === stableJson(asData(b));

/** Names that would write to an object's prototype instead of the object. */
const prototypeNames = new Set(['__proto__', 'constructor', 'prototype']);

const settingsInputs = z.strictObject({
  /** Home-relative: `~/.config/tool/settings.json`. */
  path: z.string().startsWith('~/'),
  format: z.enum(['json', 'toml']),
  /** The names from the top of the file down to the key: `['env', 'MODE']`. */
  key: z
    .array(
      z
        .string()
        .min(1)
        .refine((name) => !prototypeNames.has(name), 'a name that reaches an object prototype'),
    )
    .min(1),
  /** The whole value of the key. A string that starts `~/` is written as an absolute path. */
  value: z.json(),
});

export type SettingsInputs = z.infer<typeof settingsInputs>;

/** What the file holds at the key: nothing, or the live value. */
export type SettingsFound = { present: false } | { present: true; value: unknown };

/**
 * A declared value with every string that starts with `~/` made absolute, as it is written to a
 * settings file, since a tool that reads a path from its settings needs the
 * absolute path and no shell expands one for them. A string that holds `~/` further in is kept.
 */
export function expandHome(value: unknown, home: string): unknown {
  if (typeof value === 'string') {
    return value.startsWith('~/') ? `${home}/${value.slice(2)}` : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => expandHome(v, home));
  }
  if (isTable(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandHome(v, home)]));
  }
  return value;
}

/** The value at a key, or `{ present: false }` when a name on the way is missing or not a table. */
export function valueAt(data: Json, key: readonly string[]): SettingsFound {
  let node: unknown = data;
  for (const name of key) {
    if (!isTable(node) || !Object.hasOwn(node, name)) {
      return { present: false };
    }
    node = node[name];
  }
  return { present: true, value: node };
}

/** The names down to the first one on the way to the key that holds something other than a table. */
function blockedAt(data: Json, key: readonly string[]): string[] | undefined {
  let node = data;
  for (const [i, name] of key.slice(0, -1).entries()) {
    if (!Object.hasOwn(node, name)) {
      return undefined;
    }
    const next = node[name];
    if (!isTable(next)) {
      return key.slice(0, i + 1);
    }
    node = next;
  }
  return undefined;
}

/**
 * Sets one key, creating the tables on the way and leaving every sibling alone. Throws when a name
 * on the way holds something other than a table, which it never replaces.
 */
export function setKey(target: Json, key: readonly string[], value: unknown): void {
  let node = target;
  for (const part of key.slice(0, -1)) {
    if (prototypeNames.has(part)) {
      throw new Error(`${part} reaches an object prototype`);
    }
    if (!Object.hasOwn(node, part)) {
      node[part] = {};
    } else if (!isTable(node[part])) {
      throw new Error(`${part} holds something other than a table`);
    }
    node = node[part] as Json;
  }
  const last = key.at(-1);
  if (last === undefined || prototypeNames.has(last)) {
    throw new Error(`${last ?? 'an empty key'} cannot be set`);
  }
  node[last] = value;
}

/**
 * The first pair of keys where one lies inside the other, such as `env` and `env.MODE`: set
 * together, the later write would decide what the earlier one meant. Equal keys are not a pair.
 */
export function ancestorConflict(
  keys: readonly (readonly string[])[],
): [readonly string[], readonly string[]] | undefined {
  for (const outer of keys) {
    for (const inner of keys) {
      if (inner.length > outer.length && outer.every((name, i) => name === inner[i])) {
        return [outer, inner];
      }
    }
  }
  return undefined;
}

/** The settings as an object: `{}` for a file with no text; a failure says only what is wrong, never what the file holds. */
export function parseSettings(text: string | null, format: 'json' | 'toml'): Json {
  if (text === null || text.trim() === '') {
    return {};
  }
  let data: unknown;
  try {
    data = format === 'json' ? JSON.parse(text) : parse(text);
  } catch {
    throw new Error(`it is not valid ${format}`);
  }
  if (!isTable(data)) {
    throw new Error(`it is ${format}, but not a table of keys`);
  }
  return data;
}

/** The file's text: JSON keeps two-space indentation; TOML is re-serialized. */
export function renderSettings(data: Json, format: 'json' | 'toml'): string {
  return format === 'json' ? `${JSON.stringify(data, null, 2)}\n` : `${stringify(data)}\n`;
}

/** What is at a settings path: the parsed text and the file's bits, or why it is not a shape handspike knows. */
export async function readSettingsFile(
  executor: Executor,
  path: string,
  format: 'json' | 'toml',
): Promise<
  | { ok: true; text: string | null; data: Json; expected: { sha256: string; mode: number } | null }
  | { ok: false; reason: string; findings: unknown }
> {
  const info = await executor.stat(path);
  if (info !== null && info.type !== 'file') {
    return {
      ok: false,
      reason: `a ${info.type} is at ${path}, not a file`,
      findings: { path, type: info.type, linkTarget: info.linkTarget },
    };
  }
  const bytes = info === null ? null : await executor.readFile(path);
  if (info !== null && bytes === null) {
    throw destinationChanged(path);
  }
  const expected =
    bytes !== null && info !== null ? { sha256: sha256(bytes), mode: info.mode } : null;
  const text = bytes === null ? null : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  try {
    return { ok: true, text, data: parseSettings(text, format), expected };
  } catch (error) {
    return {
      ok: false,
      reason: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      findings: { path, format },
    };
  }
}

/** The value as capture's redaction shows it under the key's last name, which says what it is. */
function shownValue(key: readonly string[], value: unknown): unknown {
  const name = key.at(-1) ?? '';
  return (redactValue({ [name]: value }) as Json)[name];
}

type Item = { inputs: SettingsInputs; found: SettingsFound };

/** Writes every item of one file in one go: its live text read again, each key set, one backup, one write. */
async function writeFileOf(
  ctx: FormulaContext,
  path: string,
  items: readonly Item[],
): Promise<string> {
  const { inputs } = items[0]!;
  const file = resolvePath(ctx.executor, path);
  const read = await readSettingsFile(ctx.executor, file, inputs.format);
  if (!read.ok) {
    throw new Error(read.reason);
  }
  for (const item of items) {
    setKey(read.data, item.inputs.key, expandHome(item.inputs.value, ctx.executor.home));
  }
  // A file that was not there is made for the account alone: a value set in it can be a secret.
  const backup = await ctx.changeWithBackup(file, read.expected, {
    content: renderSettings(read.data, inputs.format),
    mode: read.expected?.mode ?? 0o600,
  });
  return `set ${items.map((i) => i.inputs.key.join('.')).join(', ')} in ${path}, kept every other key${
    backup === null ? '' : `; backup in ${backup}`
  }`;
}

/**
 * One key of a settings file another program shares with handspike (ADR-0013, ADR-0024), set to one
 * value; every other key is kept. Several keys of one file are written together, in one write.
 * A file that is not a file, that is not the declared format, or that is not a table of keys is a
 * shape it does not know, and so is a name on the way to the key that holds something other than a
 * table, which is never replaced. A key and its own ancestor in one batch are refused untouched,
 * since the later write would decide what the earlier one meant; the planner's `refuseNestedKeys`
 * refuses them across a run. A file that fails leaves the others of its batch to be written. A
 * secret value is hidden by the key's last name, as capture hides it.
 */
export const settingsKey: Formula<SettingsInputs, SettingsFound> = {
  name: 'settings.key',
  version: 2,
  privilege: 'user',
  inputs: settingsInputs,
  subject: (inputs) => JSON.stringify([inputs.path, inputs.key]),
  describe: (inputs) => `set ${inputs.key.join('.')} in ${inputs.path}`,
  redact: (inputs) => ({ ...inputs, value: shownValue(inputs.key, inputs.value) as never }),
  async probe(ctx, inputs) {
    const read = await readSettingsFile(
      ctx.executor,
      resolvePath(ctx.executor, inputs.path),
      inputs.format,
    );
    if (!read.ok) {
      return { known: false, reason: read.reason, findings: read.findings };
    }
    const blocked = blockedAt(read.data, inputs.key);
    if (blocked !== undefined) {
      return {
        known: false,
        reason: `${inputs.path} holds ${blocked.join('.')}, which is not a table, where ${inputs.key.join('.')} must go`,
        findings: { path: inputs.path, at: blocked },
      };
    }
    return { known: true, found: valueAt(read.data, inputs.key) };
  },
  // Both sides are compared in the captured `~/` form (ADR-0039): the value written in full and
  // the declared `~/` value are one, and so is a `~/` value another writer put in the file.
  check: (inputs, found, home) =>
    found.present && sameValue(homeRelative(found.value, home), homeRelative(inputs.value, home)),
  // The value as capture shows it under the key's last name, a fingerprint for a secret, on both
  // sides; the live value is put in the data form first, so a date is its text.
  drift: {
    recorded: settingsInputs,
    record: (inputs, _found, home) => ({
      ...inputs,
      value: shownValue(inputs.key, homeRelative(inputs.value, home)) as never,
    }),
    async probe(ctx, recorded) {
      const probed = await settingsKey.probe(ctx, recorded);
      if (!probed.known || !probed.found.present) {
        return probed;
      }
      const live = homeRelative(asData(probed.found.value), ctx.executor.home);
      return { known: true, found: { present: true, value: shownValue(recorded.key, live) } };
    },
    holds: (recorded, found, home) =>
      found.present && sameValue(found.value, homeRelative(recorded.value, home)),
  } satisfies Drift<SettingsInputs, SettingsFound, SettingsInputs>,
  apply: (ctx, inputs, found) => settingsKey.applyMany!(ctx, [{ inputs, found }]),
  async applyMany(ctx, items) {
    const outcomes: string[] = [];
    const refused = new Map<number, string>();
    const indexed = items.map((item, position) => ({ ...item, position }));
    let ok = true;
    for (const [path, group] of Map.groupBy(indexed, (i) => i.inputs.path)) {
      const conflict = ancestorConflict(group.map((i) => i.inputs.key));
      try {
        if (conflict !== undefined) {
          throw new Error(
            `${conflict[0].join('.')} and ${conflict[1].join('.')}, which lies inside it, are both set in one batch`,
          );
        }
        outcomes.push(await writeFileOf(ctx, path, group));
      } catch (error) {
        ok = false;
        const detail = `${path}: ${error instanceof Error ? error.message : String(error)}`;
        if (error instanceof Error && 'code' in error && error.code === 'ECHANGED') {
          for (const { position } of group) {
            refused.set(position, detail);
          }
        } else {
          outcomes.push(detail);
        }
      }
    }
    // Keep recovery details with the refused items, away from unrelated successes.
    const detail = outcomes.length > 0 ? outcomes.join('; ') : (refused.get(0) ?? '');
    return { ok, detail, refused };
  },
};
