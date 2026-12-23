import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

import { within } from '../apply/finisher.js';
import { pairingSummaries } from '../database/node-list.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import type { UpdateCause } from '../database/updates.js';
import { knownAtVersion } from './runner.js';
import type { UpdateRunner } from './runner.js';

// When the Hub starts the steps on its own: upgrading the Hub is the operator's
// command, so the service brings each Node to its version without another one. A Node is not at
// the Hub's version when its last report does not name it for both programs, or its Agent
// connection names another version. The Hub starts the steps for such a Node when it records a
// report, when the Node's connection becomes open for calls, and, for every paired Node neither
// revoked nor to pair again, when it starts and on an interval, since a Node it cannot reach tells
// it nothing. It also asks for a Node at the version whose last steps ended without success, so that
// a late return clears that. The runner decides whether a Node gets a step; the scheduler only asks,
// once at a time per Node.

/** How often the Hub looks for Nodes not known to be at its version: every 10 minutes. */
export const defaultSweepMs = 10 * 60 * 1000;

/** How long `stop` waits for the steps in flight. Loom ends a signalled action after 500 ms. */
export const defaultStopBoundMs = 200;

export type UpdateSchedulerSettings = {
  readonly database: Database;
  readonly runner: UpdateRunner;
  /** The Hub's Agent connections, whose version is the Agent's. */
  readonly calls: Pick<AgentCalls, 'agentVersion'>;
  /** The Hub's own version. */
  readonly version: string;
  readonly warn: (message: string) => void;
  readonly sweepMs?: number;
  readonly stopBoundMs?: number;
};

export type UpdateScheduler = {
  /**
   * Starts the steps for `node` when `report` shows either program at another version, or its
   * connection names another version, or its last steps ended without success.
   */
  readonly afterReport: (node: NodeIdentity, report: Report) => void;
  /**
   * Starts the steps, under the rules of a sweep, for `node` once its connection is open for calls,
   * when it is not known to be at the version. Resolves when they end.
   */
  readonly afterOpenForCalls: (node: NodeIdentity) => Promise<void>;
  /**
   * Starts the steps for every paired Node, neither revoked nor to pair again, now and on the
   * interval; the runner skips each one known to be at the version.
   */
  readonly start: () => void;
  /** Looks once for the Nodes to bring to the version, and resolves when their steps end. */
  readonly sweep: () => Promise<void>;
  /** Stops the interval and the steps in flight, waiting for them for at most the stop bound. */
  readonly stop: () => Promise<void>;
};

export function updateScheduler(settings: UpdateSchedulerSettings): UpdateScheduler {
  const { calls, database, runner, version, warn } = settings;
  const inFlight = new Map<NodeIdentity, Promise<void>>();
  const reports = lastReports(database);
  const atVersion = (node: NodeIdentity, versions = reports.get(node)?.versions): boolean =>
    knownAtVersion(versions, calls.agentVersion(node), version);
  const updates = updateStore(database);
  // Whether the runner has nothing to do for a Node: it is at the version, and its record says so.
  const settled = (node: NodeIdentity, versions?: Report['versions']): boolean => {
    const state = updates.get(node)?.state;
    return atVersion(node, versions) && state !== 'operator' && state !== 'offline';
  };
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
          // The failures of an Agent that has not come back already say how to recover it.
          const advice =
            updates.get(node)?.notBack === undefined
              ? [`Recover it, then run handspike-hub node update ${node}.`]
              : [];
          warn(
            [
              `The steps to bring ${node} to ${version} failed:`,
              ...outcome.failures,
              ...advice,
            ].join(' '),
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
    const nodes = [...pairingSummaries(database)]
      .filter(([, summary]) => summary.pairing === 'paired')
      .map(([node]) => nodeIdentitySchema.parse(node))
      .toSorted();
    await Promise.all(nodes.map(async (node) => bring(node, 'schedule')));
  };

  return {
    afterOpenForCalls: async (node) => {
      if (!settled(node)) {
        await bring(node, 'schedule');
      }
    },
    afterReport: (node, report) => {
      if (!settled(node, report.versions)) {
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
