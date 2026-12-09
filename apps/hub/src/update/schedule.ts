import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';

import { within } from '../apply/finisher.js';
import type { UpdateCause } from '../database/updates.js';
import { bothAt } from './runner.js';
import type { UpdateRunner } from './runner.js';

// When the Hub starts the steps on its own (ADR-0040): upgrading the Hub is the operator's command,
// so the service brings each Node to its version without another one. It starts them when it
// records a report that shows the Agent or the CLI at another version, and, for the Nodes not known
// to be at its version, when it starts and on an interval, since a Node it cannot reach tells it
// nothing. The runner decides whether a Node gets a step; the scheduler only asks, once at a time
// per Node.

/** How often the Hub looks for Nodes not known to be at its version: every 10 minutes. */
export const defaultSweepMs = 10 * 60 * 1000;

/** How long `stop` waits for the steps in flight. Loom ends a signalled action after 500 ms. */
export const defaultStopBoundMs = 200;

export type UpdateSchedulerSettings = {
  readonly database: Database;
  readonly runner: UpdateRunner;
  /** The Hub's own version. */
  readonly version: string;
  readonly warn: (message: string) => void;
  readonly sweepMs?: number;
  readonly stopBoundMs?: number;
};

export type UpdateScheduler = {
  /** Starts the steps for `node` when `report` shows either program at another version. */
  readonly afterReport: (node: NodeIdentity, report: Report) => void;
  /** Starts the steps for every paired Node not known to be at the version, now and on the interval. */
  readonly start: () => void;
  /** Looks once for the Nodes to bring to the version, and resolves when their steps end. */
  readonly sweep: () => Promise<void>;
  /** Stops the interval and the steps in flight, waiting for them for at most the stop bound. */
  readonly stop: () => Promise<void>;
};

export function updateScheduler(settings: UpdateSchedulerSettings): UpdateScheduler {
  const { database, runner, version, warn } = settings;
  const inFlight = new Map<NodeIdentity, Promise<void>>();
  const pairedNodes = database.query<{ identity: string }, []>(
    'SELECT identity FROM node WHERE revoked_at IS NULL AND agent_origin IS NOT NULL ORDER BY identity',
  );
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const bring = (node: NodeIdentity, cause: UpdateCause): Promise<void> => {
    const held = inFlight.get(node);
    if (held !== undefined || stopped) {
      return held ?? Promise.resolve();
    }
    const work = (async () => {
      try {
        const outcome = await runner.bring(node, cause);
        if (outcome.kind === 'operator') {
          warn(
            `Both steps to bring ${node} to ${version} failed: ${outcome.failures.join(' ')} Recover it, then run handspike-hub node update ${node}.`,
          );
        }
      } catch (error) {
        warn(
          `The Hub could not bring ${node} to ${version}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        inFlight.delete(node);
      }
    })();
    inFlight.set(node, work);
    return work;
  };

  const sweep = async (): Promise<void> => {
    const nodes = pairedNodes.all().map((row) => nodeIdentitySchema.parse(row.identity));
    await Promise.all(nodes.map(async (node) => bring(node, 'schedule')));
  };

  return {
    afterReport: (node, report) => {
      if (!bothAt(report.versions, version)) {
        void bring(node, 'report');
      }
    },
    start: () => {
      void sweep();
      timer = setInterval(() => {
        void sweep();
      }, settings.sweepMs ?? defaultSweepMs);
    },
    stop: async () => {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
      }
      runner.stop();
      await within(Promise.all(inFlight.values()), settings.stopBoundMs ?? defaultStopBoundMs);
    },
    sweep,
  };
}
