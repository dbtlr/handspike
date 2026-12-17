import type { InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import { networkCall } from '@handspike/api/network.js';
import { readBody } from '@handspike/api/read-body.js';
import { runPushSchema, runWithdrawSchema } from '@handspike/api/run.js';
import type { AgentStatus } from '@handspike/api/status.js';
import { agentPolicy, agentUpdatePolicy, decideVersion } from '@handspike/api/version.js';
import type { AgentHandlers } from '@handspike/service/agent-connection.js';
import type { z } from 'zod';

import type { RunAnswer, RunQueue } from '../runs/queue.js';
import type { Updater } from '../update/updater.js';

// The calls the Hub makes to a paired Agent over the Agent connection (ADR-0054), the only way the
// Hub reaches an Agent: the run call and the withdrawal through `runCallAnswer`, the status through
// `agentStatus`, the inventory refresh, whose answer names its sequence in the body, and the update
// call, whose body is the manifest alone and whose binaries the Agent downloads.

/** What the calls need of a paired Agent. */
export type CallSettings = {
  /** The Agent's own handspike version. */
  readonly version: string;
  /** This process's instance identity, which the status call answers. */
  readonly instance: InstanceIdentity;
  /** The Node the Agent was paired as. */
  readonly node: NodeIdentity;
  /** What answers a push and a withdrawal (ADR-0044). */
  readonly runs: Pick<RunQueue, 'push' | 'withdraw'> &
    Partial<Pick<RunQueue, 'network' | 'networkHeld'>>;
  /** Publishes a fresh inventory and gives its sequence, or `undefined` when it publishes none. */
  readonly refreshInventory: () => Promise<number | undefined>;
  /** What answers the update call (ADR-0041, ADR-0054). */
  readonly update: Pick<Updater, 'connectionCall'>;
};

/** An answer to a call: the status a record sets, and the body when it has one. */
export type CallAnswer = { readonly status: number; readonly body?: unknown };

/**
 * The Agent's status, as the status call answers it (ADR-0053): its version, its Node, its
 * instance, and `sudo` when it serves runs.
 */
export function agentStatus({
  instance,
  node,
  servesRuns,
  version,
}: {
  readonly instance: InstanceIdentity;
  readonly node: NodeIdentity;
  readonly servesRuns: boolean;
  readonly version: string;
}): AgentStatus {
  return { instance, ...(servesRuns ? { sudo: true } : {}), node, program: 'agent', version };
}

/**
 * The answer to a run call or a withdrawal whose body is `text`: 400 `malformed` with a detail that
 * names the field and no value when `schema` refuses it, otherwise what `answer` gives. `what`
 * names the whole body, such as `The push`.
 */
export function runCallAnswer<Request, Body>(
  text: string,
  schema: z.ZodType<Request>,
  what: string,
  answer: (request: Request) => RunAnswer<Body>,
):
  | RunAnswer<Body>
  | {
      readonly status: 400;
      readonly body: { readonly code: 'malformed'; readonly detail: string };
    } {
  const read = readBody(text, schema, what, 'the Agent');
  if (read.kind === 'malformed') {
    return { body: { code: 'malformed', detail: read.detail }, status: 400 };
  }
  return answer(read.value);
}

// The text of a call's body as JSON, as a request would carry it, or `undefined` when
// it cannot be written, as for a value nested past the stack's depth. A call with no body is
// `null`, which no schema of a call that has one accepts.
function textOf(body: unknown): string | undefined {
  try {
    return JSON.stringify(body ?? null);
  } catch {
    return undefined;
  }
}

// The answer to a run call or a withdrawal whose body came in a frame, read from its JSON text.
function runCall<Request, Body>(
  body: unknown,
  schema: z.ZodType<Request>,
  what: string,
  answer: (request: Request) => RunAnswer<Body>,
): CallAnswer {
  const text = textOf(body);
  return text === undefined
    ? { body: { code: 'malformed', detail: `${what} is missing or not valid.` }, status: 400 }
    : runCallAnswer(text, schema, what, answer);
}

/**
 * The `serve` of `connectAgent` for a paired Agent. A call from a Hub at another version than the
 * Agent's own is answered 426 with the body of ADR-0040, except the update call, which a Hub at
 * any version makes. Then:
 *
 * - `run` and `withdraw`: what the run queue's `push` or `withdraw` answers, or 400 `malformed`
 *   for a body its schema refuses. Both are synchronous, so one is served at a time.
 * - `network`: 200 when the matching barrier or recovery check accepts the action, else 409.
 * - `status`: 200 with the Agent's status.
 * - `inventory`: 200 with the `sequence` the refresh published, or 503 `inventory_unavailable`.
 * - `update`: what the Updater's `connectionCall` answers, with the version the hello named.
 * - Any other name: 404 `not_found`.
 *
 * Never rejects: a call whose work throws is answered 500 with no body, so no thrown message, which
 * could hold a value sent, leaves the Agent. The sudo password of a push stays in memory, in the
 * frame and the run queue.
 */
export function agentCalls(settings: CallSettings): AgentHandlers['serve'] {
  const { instance, node, runs, version } = settings;
  const status = agentStatus({ instance, node, servesRuns: true, version });
  const serveCall = async ({
    body,
    hub,
    name,
    signal,
  }: Parameters<AgentHandlers['serve']>[0]): Promise<CallAnswer> => {
    const decision = decideVersion(
      hub,
      name === 'update' ? agentUpdatePolicy(version) : agentPolicy(version),
    );
    if (!decision.accepted) {
      return { body: decision.answer, status: 426 };
    }
    switch (name) {
      case 'run': {
        return runCall(body, runPushSchema, 'The push', runs.push);
      }
      case 'withdraw': {
        return runCall(body, runWithdrawSchema, 'The withdrawal', runs.withdraw);
      }
      case 'status': {
        return { body: status, status: 200 };
      }
      case 'inventory': {
        const sequence = await settings.refreshInventory();
        return sequence === undefined
          ? { body: { code: 'inventory_unavailable' }, status: 503 }
          : { body: { sequence }, status: 200 };
      }
      case 'network': {
        const parsed = networkCall.safeParse(body);
        if (!parsed.success) {
          return { body: { code: 'malformed' }, status: 400 };
        }
        const { action, operation, run } = parsed.data;
        return (await runs.network?.(parsed.data))
          ? { body: { action, node, operation, run }, status: 200 }
          : { body: { code: 'network_held' }, status: 409 };
      }
      case 'update': {
        if (runs.networkHeld?.() && Bun.semver.order(decision.sender.version, version) < 0) {
          return {
            body: {
              detail:
                'A downgrade could lose the network hold. Restore a matching Hub or install a compatible Agent manually, preserving the state folder.',
              instance,
              outcome: 'refused',
              reason: 'version_mismatch',
            },
            status: 422,
          };
        }
        return settings.update.connectionCall(body, decision.sender.version, signal);
      }
      default: {
        return { body: { code: 'not_found' }, status: 404 };
      }
    }
  };

  return async (call) => {
    try {
      return await serveCall(call);
    } catch {
      return { status: 500 };
    }
  };
}
