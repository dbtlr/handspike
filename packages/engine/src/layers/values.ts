import { isDeepStrictEqual } from 'node:util';

import { InvalidFleetFileError } from '../fleet/repo.js';
import { stableJson } from '../settings/values.js';

export type Scoped<T> = { scope: string; value: T };
export type ValuePath = (string | number)[];
// Paths use keys and final list indices, so dots in a setting name are unambiguous.
export type Origin = { path: ValuePath; scopes: string[] };

/**
 * Where a declaration a recipe use placed comes from: the Fleet's own use, which an operator edits,
 * with the scopes that declared it, then the innermost use when a recipe's definition nests it, and
 * the declaration in `recipes.yaml`. An addition's own path already names its Fleet use.
 */
export function placedIn({ uses, at }: { uses: { at: string; scopes: string[] }[]; at: string }) {
  const [outer] = uses;
  const inner = uses.at(-1);
  if (outer === undefined || inner === undefined) {
    return at;
  }
  const named = (use: { at: string; scopes: string[] }) =>
    `${use.at}${use.scopes.length ? ` in ${use.scopes.join(', ')}` : ''}`;
  if (inner === outer || inner.at.startsWith(`${outer.at}.`)) {
    return `${named(inner)} at ${at}`;
  }
  return `${named(outer)}, through ${named(inner)} at ${at}`;
}

/** The files of `scopes` that hold the document `name`, such as `keys.yaml`, for a message. */
export const scopeFiles = (scopes: readonly string[], name: string): string =>
  [...new Set(scopes)].map((scope) => `layers/${scope}/${name}`).join(' and ');

export const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Names join into dotted step names, such as `<repeat>.<entry>.<step>`, so a dot in one of them
// would make the joined name ambiguous.
export function checkName(name: string, kind: string) {
  if (!/^[A-Za-z0-9_-]+$/u.test(name)) {
    throw new Error(`${kind} name "${name}" must use only ASCII letters, digits, - and _`);
  }
  if (name === '__proto__') {
    throw new Error(`${kind} name __proto__ is reserved`);
  }
}

export const isTag = (scope: string) => scope.startsWith('tag-');

// A reset in one tag must never erase a peer just because its name sorts earlier.
export function scopeGroups<T>(parts: Scoped<T>[]) {
  return Map.groupBy(parts, ({ scope }) => (isTag(scope) ? 'tags' : scope)).values();
}

function winningParts<T>(parts: Scoped<T>[]) {
  const last = parts.at(-1);
  if (!last || !isTag(last.scope)) {
    return parts.slice(-1);
  }
  // A named list can extend one entry more than once in the same scope.
  const tags = new Map<string, Scoped<T>>();
  for (const part of parts) {
    if (isTag(part.scope)) {
      tags.set(part.scope, part);
    }
  }
  return [...tags.values()];
}

/** Project a field while preserving scope and ignoring declarations that omit it. */
export function scopedField<V, T>(parts: Scoped<V>[], pick: (value: V) => T | undefined) {
  return parts.flatMap(({ scope, value }) => {
    const item = pick(value);
    return item === undefined ? [] : [{ scope, value: item }];
  });
}

/** A Node choice settles only this value. A sibling choice cannot break a tie. */
export function selectValue<T>(parts: Scoped<T>[], path: ValuePath, origins: Origin[]): T {
  const last = parts.at(-1);
  if (!last) {
    throw new Error(`No value for ${path.join('.')}`);
  }
  const winners = winningParts(parts);
  const scopes = winners.map((part) => part.scope);
  if (winners.some((part) => !isDeepStrictEqual(part.value, last.value))) {
    throw new InvalidFleetFileError(path.join('.'), [
      `conflicting declarations in ${scopes.join(', ')}. Set this value at Node scope to resolve the conflict`,
    ]);
  }
  origins.push({ path, scopes });
  return last.value;
}

type ListEntry = { remove: string } | { value: unknown };
type ResolveText = (text: string, scope: string, path: ValuePath) => string | number | boolean;

/** Decode removal syntax before substitution so a variable can supply a literal exclusion. */
function listEntry(
  value: unknown,
  scope: string,
  path: ValuePath,
  resolve: ResolveText,
): ListEntry {
  if (typeof value !== 'string') {
    return { value };
  }
  let count = 0;
  while (value[count] === '!') {
    count++;
  }
  const result = resolve(value.slice(Math.ceil(count / 2)), scope, path);
  return count % 2 === 1 ? { remove: String(result) } : { value: result };
}

const isNamed = (item: unknown): item is Record<string, unknown> & { name: string } =>
  isMap(item) && typeof item.name === 'string';

/** Group by identity before descending, so a Node can settle just one named field. */
function composeList(
  parts: Scoped<unknown[]>[],
  path: ValuePath,
  origins: Origin[],
  resolve: ResolveText,
) {
  const lists = parts.map(({ scope, value }) => ({
    scope,
    entries: value.map((item, index) => listEntry(item, scope, [...path, index], resolve)),
  }));
  const named = lists.every(({ entries }) =>
    entries.every((entry) => 'remove' in entry || isNamed(entry.value)),
  );
  const items = lists.flatMap(({ scope, entries }) => {
    // In an ordinary union, removal wins within the incoming list regardless of position.
    const removed = new Set(entries.flatMap((entry) => ('remove' in entry ? [entry.remove] : [])));
    return entries
      .filter(
        (entry) =>
          named ||
          'remove' in entry ||
          typeof entry.value !== 'string' ||
          !removed.has(entry.value),
      )
      .map((entry) => ({ scope, entry }));
  });
  const directions = new Map<string, Scoped<boolean>[]>();
  for (const { scope, entry } of items) {
    const value = 'remove' in entry ? entry.remove : entry.value;
    const name = named && isNamed(value) ? value.name : value;
    if (typeof name === 'string') {
      const choices = directions.get(name) ?? [];
      choices.push({ scope, value: 'value' in entry });
      directions.set(name, choices);
    }
  }
  for (const [name, choices] of directions) {
    selectValue(choices, [...path, name], []);
  }
  const members = new Map<string, Scoped<unknown>[]>();
  for (const [index, { scope, entry }] of items.entries()) {
    if ('remove' in entry) {
      // A disputed removal must wait for the Node's choice, preserving inherited fields.
      const opposed =
        isTag(scope) &&
        directions
          .get(entry.remove)
          ?.some((part) => part.value && isTag(part.scope) && part.scope !== scope);
      if (!opposed) {
        members.delete(stableJson(entry.remove));
      }
      continue;
    }
    const { value } = entry;
    // Unnamed maps and lists are whole members. Compose their inner lists before comparing them.
    const member =
      !named && typeof value === 'object'
        ? composeValue([{ scope, value }], [...path, index], [], resolve)
        : value;
    // Sorted keys make two maps that differ only in key order one member.
    const key = stableJson(named && isNamed(value) ? value.name : member);
    const values = members.get(key) ?? [];
    values.push({ scope, value: member });
    members.set(key, values);
  }
  return [...members.values()].map((values, index) =>
    named
      ? composeValue(values, [...path, index], origins, resolve)
      : selectValue(values, [...path, index], origins),
  );
}

const kind = (value: unknown) => (isMap(value) ? 'map' : Array.isArray(value) ? 'list' : 'scalar');

/** Only contributions of the effective kind since the last replacement can merge. */
export function composeValue(
  parts: Scoped<unknown>[],
  path: ValuePath,
  origins: Origin[],
  resolve: ResolveText = (text) => text,
): unknown {
  const last = parts.at(-1);
  if (!last || kind(last.value) === 'scalar') {
    // A shadowed declaration may reference a variable that this Node does not define.
    const literalName = path.at(-1) === 'name' && typeof path.at(-2) === 'number';
    const effective = winningParts(parts).map(({ scope, value }) => ({
      scope,
      value: !literalName && typeof value === 'string' ? resolve(value, scope, path) : value,
    }));
    return selectValue(effective, path, origins);
  }
  const shape = kind(last.value);
  const compatible: Scoped<unknown>[] = [];
  for (const group of scopeGroups(parts)) {
    const matches = group.filter((part) => kind(part.value) === shape);
    if (matches.length !== group.length) {
      if (group.includes(last)) {
        selectValue(group, path, origins);
      }
      compatible.length = 0;
    }
    compatible.push(...matches);
  }
  const start = origins.length;
  const result =
    shape === 'list'
      ? composeList(compatible as Scoped<unknown[]>[], path, origins, resolve)
      : composeMap(compatible as Scoped<Record<string, unknown>>[], path, origins, resolve);
  if (origins.length === start) {
    // An empty map or a list whose last entry was removed is a value in its own right.
    origins.push({ path, scopes: winningParts(compatible).map((part) => part.scope) });
  }
  return result;
}

function composeMap(
  parts: Scoped<Record<string, unknown>>[],
  path: ValuePath,
  origins: Origin[],
  resolve: ResolveText,
): Record<string, unknown> {
  const fields = new Map<string, Scoped<unknown>[]>();
  for (const { scope, value } of parts) {
    for (const [key, child] of Object.entries(value)) {
      const values = fields.get(key) ?? [];
      values.push({ scope, value: child });
      fields.set(key, values);
    }
  }
  return Object.fromEntries(
    [...fields].map(([key, values]) => [
      key,
      composeValue(values, [...path, key], origins, resolve),
    ]),
  );
}
