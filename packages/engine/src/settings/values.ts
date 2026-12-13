import { isTable } from '../capture/home.js';

export type Json = Record<string, unknown>;
/** A value as the data JSON holds: a date as its text, no undefined member, no prototype. */
export function asData(value: unknown): unknown {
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

// Use sorted object keys. Dates and non-finite numbers have no JSON spelling and must
// never match a string, an empty table or null when verifying an addition for removal.
export function stableJson(value: unknown): string {
  if (value instanceof Date) {
    return `date(${value.toISOString()})`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (isTable(value)) {
    const fields = Object.keys(value)
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Equal as data, the one rule the formulas' checks and the planner share: key order and an
 * object's prototype do not matter, absent equals null, and a date is its ISO text
 * (`toISOString`), so two dates differ and a date is not an empty table. A date a TOML file
 * writes in another form, such as one with an offset or a local time, is not equal to that text.
 */
export const sameValue = (a: unknown, b: unknown): boolean =>
  stableJson(asData(a)) === stableJson(asData(b));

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
export function blockedAt(data: Json, key: readonly string[]): string[] | undefined {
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
