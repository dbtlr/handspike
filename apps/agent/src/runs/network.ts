import type { RunIdentity } from '@handspike/api/identity.js';
import {
  networkBarrier,
  networkFailure,
  networkTimeoutMs,
  recoveryAdvice,
} from '@handspike/api/network.js';
import type { NetworkBarrier, NetworkCall } from '@handspike/api/network.js';
import { runPayloadSchema, operationPayloadSchema } from '@handspike/api/run.js';
import { removeFileDurably, writeFileDurably } from '@handspike/service/durable.js';

import { readStateJson } from '../state/file-system.js';
import type { RunsLoop } from './queue.js';

export type NetworkOptions = {
  node?: string;
  path: string;
  platform: NodeJS.Platform;
  timeoutMs?: number;
  refresh?: () => Promise<boolean>;
};

function same(a: NetworkBarrier | undefined, b: NetworkBarrier) {
  return a?.run === b.run && a.operation === b.operation;
}

// No token or sudo authorization survives restart. Only the reason to stay stopped does.
export function networkGate(
  options: NetworkOptions,
  loop: RunsLoop,
  signal: AbortSignal,
  now: () => string,
) {
  const { path, platform, timeoutMs = networkTimeoutMs } = options;
  const saved = readStateJson(path);
  let held =
    saved.kind === 'missing'
      ? undefined
      : networkBarrier.parse(saved.kind === 'json' ? saved.value : null);
  let proof: string | undefined;
  type Decision = 'continue' | 'fail-ssh' | 'fail-agent';
  let waiting: { checked: boolean; finish: (decision: Decision) => void } | undefined;
  const clear = () => {
    removeFileDurably(path, platform);
    held = undefined;
    proof = undefined;
  };
  const arm = (id: NetworkBarrier) => {
    const barrier = networkBarrier.parse(id);
    held = barrier;
    try {
      writeFileDurably(path, JSON.stringify(barrier), platform);
    } catch {
      const failure = new Error('Cannot persist the network hold. Check the Agent state folder.');
      loop.fail(failure);
      throw failure;
    }
    proof = undefined;
  };
  // A crash between the log append and the durable marker leaves no acknowledgement.
  // Restore the marker before the first scheduled check or the first report can run.
  const logAtStart = loop.log();
  for (const run of logAtStart.unendedRuns()) {
    let interrupted: NetworkBarrier | undefined;
    for (const entry of logAtStart.runEntries(run)) {
      if (entry.kind === 'run') {
        const event = runPayloadSchema.safeParse(entry.payload).data;
        if (event?.event === 'network') {
          interrupted = { operation: event.operation, run: event.run };
        }
      } else if (interrupted) {
        const status = operationPayloadSchema.safeParse(entry.payload).data;
        if (status?.status === 'completed' && same(interrupted, status)) {
          interrupted = undefined;
        }
      }
    }
    if (interrupted && !held) {
      arm(interrupted);
    }
  }
  function report(id: NetworkBarrier, phase: 'changing' | 'checking') {
    const log = loop.log();
    const entry = log.append({
      kind: 'run',
      occurredAt: now(),
      payload: { event: 'network', phase, ...id },
    });
    if (phase === 'changing') {
      arm(id);
    }
    loop.reportNow();
    return entry.sequence;
  }
  loop.onMovedAside(() => waiting?.finish('fail-agent'));
  return {
    async after(run: RunIdentity, operation: string, stop: AbortSignal) {
      const id = { operation, run };
      if (!same(held, id) || stop.aborted) {
        throw new Error(networkFailure.change);
      }
      const { promise, resolve } = Promise.withResolvers<Decision>();
      const fail = () => resolve('fail-agent');
      const timer = setTimeout(fail, timeoutMs);
      stop.addEventListener('abort', fail, { once: true });
      waiting = { checked: false, finish: resolve };
      try {
        report(id, 'checking');
        const decision = await promise;
        if (decision !== 'continue' || stop.aborted) {
          const detail = decision === 'fail-ssh' ? networkFailure.ssh : networkFailure.agent;
          throw new Error(`${detail} ${recoveryAdvice(options.node ?? '<node>')}`);
        }
        clear();
      } finally {
        waiting = undefined;
        clearTimeout(timer);
        stop.removeEventListener('abort', fail);
      }
    },
    async before(run: RunIdentity, operation: string, stop: AbortSignal) {
      if (held || stop.aborted) {
        throw new Error(networkFailure.change);
      }
      const id = { operation, run };
      const log = loop.log();
      const sequence = report(id, 'changing');
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const expired = () => resolve(false);
      const timer = setTimeout(expired, timeoutMs);
      stop.addEventListener('abort', expired, { once: true });
      try {
        const acknowledged = await Promise.race([
          loop.untilHeld(log.identity.identity, sequence),
          promise,
        ]);
        if (acknowledged === false || stop.aborted || log !== loop.log()) {
          throw new Error(
            'The Hub did not acknowledge the network hold. No network change was attempted.',
          );
        }
      } finally {
        clearTimeout(timer);
        stop.removeEventListener('abort', expired);
      }
    },
    async call(request: NetworkCall, idle: boolean) {
      if (signal.aborted || (held && !same(held, request))) {
        return false;
      }
      if (request.action === 'recover') {
        if (!idle || !options.refresh) {
          return false;
        }
        // A lost release answer can leave just the Hub held. Repeat checks and approval.
        if (!held) {
          arm({ operation: request.operation, run: request.run });
        }
        proof = undefined;
        if (!(await options.refresh()) || !same(held, request)) {
          return false;
        }
        proof = request.proof;
        return true;
      }
      if (request.action === 'release') {
        const log = loop.log();
        if (
          !idle ||
          !held ||
          proof !== request.proof ||
          log.identity.identity !== request.log ||
          log.lastSequence() !== request.sequence
        ) {
          return false;
        }
        clear();
        return true;
      }
      if (!waiting || !held) {
        return false;
      }
      if (request.action === 'check') {
        waiting.checked = true;
        return true;
      }
      if (request.action === 'continue' && !waiting.checked) {
        return false;
      }
      waiting.finish(request.action);
      return true;
    },
    /** The change the Agent holds after, which every report names. */
    held: () => held,
  };
}
