import type { Host as LoomHost } from '@loomcli/core';

import { localExecutor } from '../executor/local.js';
import type { Host } from '../fleet/schema.js';
import { homeRelative } from './home.js';
import type { CaptureContext, CaptureOutcome, CaptureScope, Provider } from './types.js';

/** Builds the capture context over Loom's host, so tests substitute programs through mockProcess. */
export function captureContext(
  loom: LoomHost,
  host: Host,
  signal: AbortSignal,
  scope: CaptureScope = {},
): CaptureContext {
  const executor = localExecutor(loom, signal);
  const memos = new Map<string, Promise<unknown>>();
  return {
    host,
    home: loom.home,
    env: loom.env,
    workspaceRoot: scope.workspaceRoot ?? '~/workspaces',
    files: scope.files ?? [],
    signal,
    executor,
    run: executor.run,
    memo<T>(key: string, read: () => Promise<T>): Promise<T> {
      let pending = memos.get(key) as Promise<T> | undefined;
      if (pending === undefined) {
        pending = read();
        memos.set(key, pending);
      }
      return pending;
    },
  };
}

/**
 * Runs each provider in order. A provider that throws is reported as failed; the rest still run.
 * Once the context's signal aborts, its programs are ended and what they returned is no reading of
 * the host: the provider running then is failed, whatever it returned or threw, and every provider
 * after it that applies to the host is failed without being run. A provider that finished before
 * the abort keeps its result, and one that does not apply is skipped as ever.
 */
export async function capture(
  providers: readonly Provider[],
  ctx: CaptureContext,
): Promise<CaptureOutcome[]> {
  const outcomes: CaptureOutcome[] = [];
  for (const provider of providers) {
    // Whether a provider applies reads only the host description, so an abort does not change it.
    if (!provider.appliesTo(ctx.host)) {
      outcomes.push({
        provider: provider.id,
        status: 'skipped',
        summary: `does not apply to ${ctx.host.os}`,
      });
      continue;
    }
    if (ctx.signal.aborted) {
      outcomes.push(stopped(provider, `it reached ${provider.id}`, ctx.signal));
      continue;
    }
    try {
      const observation = await provider.capture(ctx);
      if (ctx.signal.aborted) {
        outcomes.push(stopped(provider, `${provider.id} finished`, ctx.signal));
        continue;
      }
      outcomes.push(
        observation.status === 'captured'
          ? {
              provider: provider.id,
              ...observation,
              data: homeRelative(observation.data, ctx.home),
            }
          : { provider: provider.id, ...observation },
      );
    } catch (error) {
      if (ctx.signal.aborted) {
        outcomes.push(stopped(provider, `${provider.id} finished`, ctx.signal));
        continue;
      }
      outcomes.push({ provider: provider.id, status: 'failed', summary: messageOf(error) });
    }
  }
  return outcomes;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The failed outcome of a provider the abort of `signal` stopped `before` it was done, naming why.
function stopped(provider: Provider, before: string, signal: AbortSignal): CaptureOutcome {
  return {
    provider: provider.id,
    status: 'failed',
    summary: `The capture was stopped before ${before}: ${messageOf(signal.reason)}`,
  };
}
