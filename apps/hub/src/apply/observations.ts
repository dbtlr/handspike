import type { JsonValue } from '@handspike/api/json.js';
import { captureSourceIdPattern } from '@handspike/api/report.js';
import {
  captureSourceIds,
  currentCaptureSourceIds,
} from '@handspike/engine/capture/sources/index.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import type { Observations } from '@handspike/engine/plan/types.js';

/** A Node's stored state as the planner reads it, or why it cannot be read as that. */
export type StoredObservations =
  | { readonly kind: 'observations'; readonly observations: Observations }
  | { readonly kind: 'unreadable'; readonly detail: string }
  | { readonly kind: 'incomplete'; readonly missing: readonly string[] };

const isObject = (value: JsonValue | undefined): value is Readonly<Record<string, JsonValue>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The capture source's outcome as `state` holds it under `key`, or what is wrong with it.
function outcomeOf(key: string, value: JsonValue): CaptureOutcome | string {
  if (!isObject(value)) {
    return `${key} is not an object`;
  }
  if (value.provider !== key) {
    return `${key} holds the result of another capture source`;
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
 * Converts a Node's stored state, the latest `observed` payload of each capture source, to the
 * planner's observations. Checks each key against the capture source id form and each value against the
 * shape of a capture outcome, and that every id in `expected`, by default every capture source the
 * engine has, is there: a new log resets the state to nothing, and a partial state would plan
 * every missing item as an install.
 */
export function observationsFromState(
  state: Readonly<Record<string, JsonValue>>,
  expected: readonly string[] = captureSourceIds,
): StoredObservations {
  const observations = new Map<string, CaptureOutcome>();
  for (const [key, value] of Object.entries(state)) {
    if (!captureSourceIdPattern.test(key)) {
      return { detail: `${JSON.stringify(key)} is not a capture source id`, kind: 'unreadable' };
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

/** A capture source's latest capture as the Hub holds it, as the state request answers it (ADR-0046). */
export type SourceOutcome = {
  readonly provider: string;
  readonly outcome: 'ok' | 'failed' | 'missing' | 'unreadable';
};

/**
 * The latest capture outcome of each capture source in `expected`, by default every source the engine
 * has, in that order, from a Node's stored state: `missing` when the state holds no result for it,
 * `unreadable` when the result is not the shape of a capture outcome, `failed` for a failed
 * capture, and `ok` for any other.
 */
export function sourceOutcomes(
  state: Readonly<Record<string, JsonValue>>,
  expected: readonly string[] = currentCaptureSourceIds(state),
): SourceOutcome[] {
  return expected.map((provider) => {
    const value = Object.hasOwn(state, provider) ? state[provider] : undefined;
    if (value === undefined) {
      return { outcome: 'missing', provider };
    }
    const outcome = outcomeOf(provider, value);
    if (typeof outcome === 'string') {
      return { outcome: 'unreadable', provider };
    }
    return { outcome: outcome.status === 'failed' ? 'failed' : 'ok', provider };
  });
}
