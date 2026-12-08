import type { JsonValue } from '@handspike/api/json.js';
import { providerIdPattern } from '@handspike/api/report.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import type { Observations } from '@handspike/engine/plan/types.js';
import { providerIds } from '@handspike/engine/providers/index.js';

/** A Node's stored state as the planner reads it, or why it cannot be read as that. */
export type StoredObservations =
  | { readonly kind: 'observations'; readonly observations: Observations }
  | { readonly kind: 'unreadable'; readonly detail: string }
  | { readonly kind: 'incomplete'; readonly missing: readonly string[] };

const isObject = (value: JsonValue | undefined): value is Readonly<Record<string, JsonValue>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The provider's outcome as `state` holds it under `key`, or what is wrong with it.
function outcomeOf(key: string, value: JsonValue): CaptureOutcome | string {
  if (!isObject(value)) {
    return `${key} is not an object`;
  }
  if (value.provider !== key) {
    return `${key} holds the result of another provider`;
  }
  const { data, status, summary } = value;
  if (typeof summary !== 'string') {
    return `${key} has no summary`;
  }
  if ((status === 'captured') !== (data !== undefined)) {
    return status === 'captured'
      ? `${key} is captured without data`
      : `${key} holds data though it is not captured`;
  }
  switch (status) {
    case 'captured': {
      if (!isObject(data)) {
        return `${key} is captured with data that is not an object`;
      }
      return { data, provider: key, status, summary };
    }
    case 'absent': {
      return { provider: key, status, summary };
    }
    case 'skipped': {
      return { provider: key, status, summary };
    }
    case 'failed': {
      return { provider: key, status, summary };
    }
    default: {
      return `${key} has a status that is none of captured, absent, skipped, or failed`;
    }
  }
}

/**
 * Converts a Node's stored state, the latest `observed` payload of each provider, to the
 * planner's observations. Checks each key against the provider id form and each value against the
 * shape of a capture outcome, and that every id in `expected`, by default every provider the
 * engine has, is there: a new log resets the state to nothing, and a partial state would plan
 * every missing item as an install.
 */
export function observationsFromState(
  state: Readonly<Record<string, JsonValue>>,
  expected: readonly string[] = providerIds,
): StoredObservations {
  const observations = new Map<string, CaptureOutcome>();
  for (const [key, value] of Object.entries(state)) {
    if (!providerIdPattern.test(key)) {
      return { detail: `${JSON.stringify(key)} is not a provider id`, kind: 'unreadable' };
    }
    const outcome = outcomeOf(key, value);
    if (typeof outcome === 'string') {
      return { detail: outcome, kind: 'unreadable' };
    }
    observations.set(key, outcome);
  }
  const missing = expected.filter((id) => !observations.has(id));
  return missing.length > 0
    ? { kind: 'incomplete', missing }
    : { kind: 'observations', observations };
}
