import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { homeRelative, isTable } from '../capture/home.js';
import type { KeptThing } from '../formula/drift.js';
import { keyLocation, keyVersion, subject } from './schema.js';
import type { KeyLocation, SettingsInputs, SettingsOperation } from './schema.js';
import { asData, expandHome, stableJson } from './values.js';
import type { SettingsFound } from './values.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const member = z.strictObject({ name: digest, hash: digest });
const additions = z.strictObject({
  whole: digest.optional(),
  list: z.array(digest).optional(),
  map: z.array(member).optional(),
});
type Additions = z.infer<typeof additions>;

const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('enforce'), hash: digest }),
  z.strictObject({ kind: z.literal('default'), hash: digest }),
  z.strictObject({ kind: z.literal('list'), items: z.array(digest) }),
  z.strictObject({ kind: z.literal('map'), entries: z.array(member) }),
]);
type Target = z.infer<typeof targetSchema>;

export const recordedKey = keyLocation.extend({ target: targetSchema, added: additions });
export type RecordedKey = z.infer<typeof recordedKey>;

const hash = (value: unknown) => sha256(stableJson(value));
const comparable = (value: unknown, home: string | undefined) =>
  hash(home === undefined ? asData(value) : homeRelative(asData(value), home));

// Drift compares home-relative values. Deletion requires the exact value we wrote.
export function target(inputs: SettingsInputs, home: string | undefined): Target {
  const { value } = inputs;
  if (inputs.hold !== 'contain') {
    return { kind: inputs.hold ?? 'enforce', hash: comparable(value, home) };
  }
  if (Array.isArray(value)) {
    return { kind: 'list', items: [...new Set(value.map((v) => comparable(v, home)))].toSorted() };
  }
  return {
    kind: 'map',
    entries: Object.entries(value as Record<string, unknown>)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, v]) => ({ name: hash(name), hash: comparable(v, home) })),
  };
}

export function previousKey(row: KeptThing | undefined) {
  if (!row || row.formula !== 'settings.key' || row.formulaVersion !== keyVersion) {
    return;
  }
  const result = recordedKey.safeParse(row.recorded);
  if (result.success && row.thing === `settings.key:${subject(result.data)}`) {
    return result.data;
  }
}

export function evidence(
  location: KeyLocation,
  previous: ReadonlyMap<string, KeptThing> | undefined,
  written: unknown,
): Additions {
  if (written !== undefined) {
    return additions.parse(written);
  }
  const prior = previousKey(previous?.get(`settings.key:${subject(location)}`));
  return prior?.format === location.format ? prior.added : {};
}

export type Edit = { key: (string | number)[]; value?: unknown };
type Change = { edits: Edit[]; added: Additions; conflict?: string };

export function status(wanted: Target, found: SettingsFound, home: string) {
  if (!found.present) {
    return 'missing';
  }
  const { value } = found;
  switch (wanted.kind) {
    case 'enforce':
    case 'default': {
      if (comparable(value, home) === wanted.hash) {
        return 'holds';
      }
      return wanted.kind === 'default' ? 'different' : 'drifted';
    }
    case 'list': {
      if (!Array.isArray(value)) {
        return 'conflict';
      }
      const live = new Set(value.map((v) => comparable(v, home)));
      return wanted.items.every((v) => live.has(v)) ? 'holds' : 'drifted';
    }
    case 'map': {
      if (!isTable(value)) {
        return 'conflict';
      }
      const live = new Map(
        Object.entries(value).map(([name, v]) => [hash(name), comparable(v, home)]),
      );
      if (
        wanted.entries.some((entry) => live.has(entry.name) && live.get(entry.name) !== entry.hash)
      ) {
        return 'conflict';
      }
      return wanted.entries.every((entry) => live.has(entry.name)) ? 'holds' : 'drifted';
    }
  }
}

export function satisfied(state: ReturnType<typeof status>) {
  return state === 'holds' || state === 'different';
}

// A map can span a TOML table or a commented YAML block. Edit changed leaves
// individually, keeping the spelling and comments of every unchanged member.
function replacements(key: string[], current: unknown, next: unknown): Edit[] {
  if (hash(current) === hash(next)) {
    return [];
  }
  if (!isTable(current) || !isTable(next)) {
    return [{ key, value: next }];
  }
  const edits: Edit[] = [];
  for (const name of Object.keys(current)) {
    if (!Object.hasOwn(next, name)) {
      edits.push({ key: [...key, name] });
    }
  }
  for (const [name, v] of Object.entries(next)) {
    const child = [...key, name];
    if (Object.hasOwn(current, name)) {
      edits.push(...replacements(child, current[name], v));
    } else {
      edits.push({ key: child, value: v });
    }
  }
  return edits;
}

type CollectionChange = Change & { result: unknown };

function listChange(
  key: string[],
  current: unknown[],
  wanted: unknown[],
  prior: Additions,
  home: string,
): CollectionChange {
  const edits: Edit[] = [];
  const list: string[] = [];
  const requested = new Map(wanted.map((v) => [comparable(v, home), v]));
  const written = new Set(prior.list);
  const occurrences = Map.groupBy(current, hash);
  const result: unknown[] = [];
  const present = new Set<string>();
  for (const item of current) {
    const exact = hash(item);
    const id = comparable(item, home);
    // Multiple identical copies leave no way to identify ours.
    if (written.has(exact) && occurrences.get(exact)?.length === 1) {
      if (!requested.has(id)) {
        edits.push({ key: [...key, result.length] });
        continue;
      }
      list.push(exact);
    }
    present.add(id);
    result.push(item);
  }
  for (const [id, item] of requested) {
    if (present.has(id)) {
      continue;
    }
    edits.push({ key: [...key, result.length], value: item });
    result.push(item);
    list.push(hash(item));
  }
  return { edits, added: list.length ? { list } : {}, result };
}

function mapChange(
  key: string[],
  current: Record<string, unknown>,
  wanted: Record<string, unknown>,
  prior: Additions,
  home: string,
): CollectionChange {
  const edits: Edit[] = [];
  const map: z.infer<typeof member>[] = [];
  const entries = new Map(Object.entries(current));
  const written = new Map(prior.map?.map((entry) => [entry.name, entry.hash]));
  const owned = (name: string) =>
    entries.has(name) && written.get(hash(name)) === hash(entries.get(name));
  for (const name of entries.keys()) {
    if (!Object.hasOwn(wanted, name) && owned(name)) {
      edits.push({ key: [...key, name] });
      entries.delete(name);
    }
  }
  for (const [name, v] of Object.entries(wanted)) {
    const ours = owned(name);
    const live = entries.get(name);
    if (entries.has(name) && comparable(live, home) === comparable(v, home)) {
      if (ours) {
        map.push({ name: hash(name), hash: hash(live) });
      }
      continue;
    }
    if (entries.has(name) && !ours) {
      return {
        edits: [],
        added: {},
        result: current,
        conflict: 'contain conflicts with an existing map entry',
      };
    }
    const path = [...key, name];
    if (ours) {
      edits.push(...replacements(path, live, v));
    } else {
      edits.push({ key: path, value: v });
    }
    entries.set(name, v);
    map.push({ name: hash(name), hash: hash(v) });
  }
  return { edits, added: map.length ? { map } : {}, result: Object.fromEntries(entries) };
}

/** Decide against this exact read. Proposed additions become evidence only after the guard succeeds. */
export function reconcile(
  input: SettingsOperation,
  found: SettingsFound,
  prior: Additions,
  home: string,
): Change {
  const { key } = input;
  const current = found.present ? found.value : undefined;
  const owns = found.present && prior.whole === hash(current);
  const remove = 'withdraw' in input;
  if (remove && owns) {
    return { edits: [{ key }], added: {} };
  }
  const wanted = remove ? undefined : expandHome(input.value, home);
  if (!remove && (!('hold' in input) || input.hold !== 'contain')) {
    const edits = satisfied(status(target(input, home), found, home))
      ? []
      : found.present
        ? replacements(key, current, wanted)
        : [{ key, value: wanted }];
    // A verified correction renews the last write only for a key we originally added.
    const correcting = prior.whole !== undefined && edits.length > 0;
    const added =
      !found.present || owns || correcting ? { whole: hash(edits.length ? wanted : current) } : {};
    return { edits, added };
  }
  let change: CollectionChange;
  const collection = remove ? current : wanted;
  if (Array.isArray(collection) && (!found.present || Array.isArray(current))) {
    change = listChange(
      key,
      Array.isArray(current) ? current : [],
      Array.isArray(wanted) ? wanted : [],
      prior,
      home,
    );
  } else if (isTable(collection) && (!found.present || isTable(current))) {
    change = mapChange(
      key,
      isTable(current) ? current : {},
      isTable(wanted) ? wanted : {},
      prior,
      home,
    );
  } else if (remove) {
    return { edits: [], added: {} };
  } else {
    return { edits: [], added: {}, conflict: 'contain needs a matching list or map' };
  }
  const { result, added, edits, conflict } = change;
  if (conflict) {
    return { edits, added, conflict };
  }
  if (!remove && (!found.present || owns)) {
    added.whole = hash(result);
  }
  if (!remove && !found.present) {
    return { edits: [{ key, value: result }], added };
  }
  return { edits, added };
}
