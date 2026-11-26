import type { Host as LoomHost } from '@loomcli/core';

import { localExecutor } from '../executor/local.js';
import type { Host } from '../fleet/schema.js';
import type { CaptureContext, CaptureOutcome, CaptureScope, Provider } from './types.js';

export { commandEnv } from './env.js';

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

/** Rewrites every string under the home folder to start with `~`, so state compares across hosts. */
export function homeRelative(value: unknown, home: string): unknown {
  if (typeof value === 'string') {
    return value.split(`${home}/`).join('~/');
  }
  if (Array.isArray(value)) {
    return value.map((v) => homeRelative(v, home));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, homeRelative(v, home)]));
  }
  return value;
}

/** Runs each provider in order. A provider that throws is reported as failed; the rest still run. */
export async function capture(
  providers: readonly Provider[],
  ctx: CaptureContext,
): Promise<CaptureOutcome[]> {
  const outcomes: CaptureOutcome[] = [];
  for (const provider of providers) {
    if (!provider.appliesTo(ctx.host)) {
      outcomes.push({
        provider: provider.id,
        status: 'skipped',
        summary: `does not apply to ${ctx.host.os}`,
      });
      continue;
    }
    try {
      const observation = await provider.capture(ctx);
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
      const reason = error instanceof Error ? error.message : String(error);
      outcomes.push({ provider: provider.id, status: 'failed', summary: reason });
    }
  }
  return outcomes;
}
