import type { JsonValue } from '@handspike/api/json.js';
import { canonicalJson } from '@handspike/api/json.js';
import { maxEntryBytes } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { captureSources } from '@handspike/engine/capture/sources/index.js';
import { packages } from '@handspike/engine/capture/sources/packages.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import type { Host as NodeHost } from '@handspike/engine/fleet/schema.js';
import type { KeptThing } from '@handspike/engine/formula/drift.js';
import { appliedPolicy, dailySeconds, policyDigest } from '@handspike/engine/formulas/updates.js';
import { packageObservation } from '@handspike/engine/packages/schema.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

import type { KeptStore } from '../state/kept.js';
import type { LocalLog, LogEntry } from '../state/log.js';
import { scheduledJobs, collectJobs } from './jobs.js';

// What the Agent's check-in captures and logs (ADR-0043): every capture source's result, compared
// with the latest `observed` entry for that source, and one new entry for each that differs.

/**
 * The host description capture reads, built from what the Agent knows: the Node's name and its
 * operating system from the platform, darwin or else debian, the two the engine knows. The
 * Agent holds no Fleet configuration, so tags and grants are empty.
 */
export function nodeHost(name: string, platform: string): NodeHost {
  return {
    access: 'admin',
    grants: [],
    lifecycle: 'long-lived',
    name,
    os: platform === 'darwin' ? 'darwin' : 'debian',
    tags: [],
  };
}

/**
 * Captures the Node with every capture source, through the run's host, within `scope`, the capture scope
 * the Hub last gave the Agent. With none, it captures no owned files. A source that throws is a `failed` outcome; capture itself does not throw.
 */
export async function captureNode({
  host,
  updates,
  executor,
  name,
  kept,
  scope,
  signal,
}: {
  readonly host: Host;
  readonly updates?: { store: KeptStore; log: LocalLog; now: Date; refresh?: boolean } | undefined;
  readonly executor?: Executor | undefined;
  readonly name: string;
  readonly kept?: readonly KeptThing[] | undefined;
  readonly scope?: CaptureScope | undefined;
  readonly signal: AbortSignal;
}): Promise<CaptureOutcome[]> {
  let packageCache;
  if (updates && scope?.packages) {
    const { log, store, now, refresh } = updates;
    const policy = appliedPolicy(kept ?? []);
    const last = store.checkedAt('availability');
    const due =
      !last || now.getTime() - Date.parse(last) >= (policy?.intervalSeconds ?? dailySeconds) * 1000;
    if (!refresh && !due) {
      const cached = z
        .object({ data: packageObservation, status: z.literal('captured') })
        .safeParse(log.latestObserved().get('packages')?.payload).data?.data;
      if (cached?.updatePolicy === (policy && policyDigest(policy))) {
        packageCache = cached;
      }
    }
    if (!packageCache) {
      store.checked('availability', now.toISOString());
    }
  }
  const sources = [...captureSources];
  if (scope?.packages) {
    sources.push(packages);
  }
  if (
    scope?.jobs ||
    kept?.some((entry) => entry.formula === 'jobs.schedule') ||
    updates?.log.latestObserved().has('jobs')
  ) {
    sources.push(scheduledJobs(scope?.jobs ?? []));
  }
  const context = {
    ...captureContext(host, nodeHost(name, host.platform), signal, scope),
    ...(executor && { executor, run: executor.run.bind(executor) }),
    kept,
    packageCache,
    packageNeeds: updates?.store.packageNeeds(),
  };
  const results = await capture(sources, context);
  if (updates && sources.some((source) => source.id === 'jobs') && !signal.aborted) {
    try {
      await collectJobs(context.executor, updates.log, updates.now, signal);
    } catch {
      return results.map((result) =>
        result.provider === 'jobs'
          ? {
              provider: 'jobs',
              status: 'failed',
              summary:
                'Job history is incomplete or unreadable. Check the local schedule and its journal.',
            }
          : result,
      );
    }
  }
  return results;
}

/**
 * Appends one `observed` entry for each outcome that differs, in canonical JSON, from the latest
 * `observed` entry for its capture source, holding the whole outcome, and returns the entries appended.
 * A log with no entry for a source records it, so a new log records every source. An outcome
 * is taken as JSON writes it, so a field JSON drops, such as one that is `undefined`, is dropped.
 * An outcome whose canonical JSON passes `maxEntryBytes` is taken as a `failed` outcome naming its
 * size, so every entry fits a report.
 */
export function logChanges({
  log,
  occurredAt,
  outcomes,
}: {
  readonly log: LocalLog;
  readonly occurredAt: string;
  readonly outcomes: readonly CaptureOutcome[];
}): readonly LogEntry[] {
  const latest = log.latestObserved();
  const appended: LogEntry[] = [];
  for (const outcome of outcomes) {
    const payload = withinEntryBound(outcome);
    const held = latest.get(outcome.provider);
    if (held === undefined || canonicalJson(held.payload) !== canonicalJson(payload)) {
      appended.push(log.append({ kind: 'observed', occurredAt, payload }));
    }
  }
  return appended;
}

// The outcome as JSON carries it, or, when that passes `maxEntryBytes` as canonical JSON, a
// `failed` outcome of its source naming its size.
function withinEntryBound(outcome: CaptureOutcome): JsonValue {
  const payload = asJson(outcome);
  const bytes = Buffer.byteLength(canonicalJson(payload));
  if (bytes <= maxEntryBytes) {
    return payload;
  }
  return asJson({
    provider: outcome.provider,
    status: 'failed',
    summary: `The result is ${bytes} bytes, over the ${maxEntryBytes} bytes one log entry carries, so it is not logged.`,
  });
}

// The outcome as JSON carries it, dropping what JSON drops. The text `JSON.stringify` writes always
// parses back to a `JsonValue`.
function asJson(outcome: CaptureOutcome): JsonValue {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the point is JSON's own rewriting.
  const value: JsonValue = JSON.parse(JSON.stringify(outcome));
  return value;
}
