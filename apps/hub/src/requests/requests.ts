import type { Database } from 'bun:sqlite';

import { unauthenticated } from '@handspike/api/credential.js';
import { runIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { readBody } from '@handspike/api/read-body.js';
import {
  needsNetworkApproval,
  applyRequestSchema,
  planRequestSchema,
  stateRunsLimit,
} from '@handspike/api/requests.js';
import type {
  ApplyAnswer,
  PlanAnswer,
  PlanRequest,
  RunRecord,
  StateAnswer,
  Stopping,
} from '@handspike/api/requests.js';
import { isRepo, loadFleet } from '@handspike/engine/fleet/repo.js';
import type { GrantName } from '@handspike/engine/fleet/schema.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { composeGrants } from '@handspike/engine/layers/compose.js';
import { packageState } from '@handspike/engine/packages/schema.js';
import { z } from 'zod';

import { applyPlan } from '../apply/apply.js';
import type { ApplyContext } from '../apply/apply.js';
import { planDigest } from '../apply/digest.js';
import { defaultStopBoundMs, within } from '../apply/finisher.js';
import { sourceOutcomes } from '../apply/observations.js';
import { planNode, planView } from '../apply/plan.js';
import { behindStore } from '../database/behind.js';
import { readJobs } from '../database/jobs.js';
import { networkHoldView } from '../database/network-hold.js';
import { runStore } from '../database/runs.js';
import { driftStore, lastReports, nodeStateStore } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import type { RunPusher } from '../runs/push.js';
import { updateStanding } from '../update/describe.js';

// The CLI's requests to the Hub: plan, apply, the run read, and state, each for the
// caller's own Node. The HTTP application routes them here after the version check and the
// credential check have accepted a CLI's credential; each answers with its status and body.

// Expose observations only. The scope fingerprint and recorded checks stay on the Hub.
const capturedPackages = z.object({
  data: packageState,
  provider: z.literal('packages'),
  status: z.literal('captured'),
});

/** What the Hub's requests act through: the same database, checkout, and pusher as `node apply`. */
export type RequestSettings = {
  readonly recovery?: ApplyContext['recovery'];
  readonly database: Database;
  /** The Hub's checkout of the Fleet configuration, or `undefined` when it serves without one. */
  readonly checkout: string | undefined;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  /** The folder of the Nodes' push locks. */
  readonly pushLocks: string;
  readonly pusher: RunPusher;
  /** The formulas the Hub describes and classifies operations by; the engine's by default. */
  readonly formulas?: ReadonlyMap<string, Formula>;
  /** Warns the Hub's operator, as of a checkout the Hub cannot read. */
  readonly warn: (message: string) => void;
};

/** The requests, each for the Node `node` whose CLI credential the request carried. */
export type RequestHandlers = {
  /** `POST /api/v1/plan`, with the request's body as text. */
  readonly plan: (node: NodeIdentity, body: string) => Promise<Response>;
  /**
   * `POST /api/v1/apply`, with the request's body as text. `accepted` says whether the Hub still
   * accepts the credential the request carried. Once it does not, the apply pushes and records
   * nothing, and answers 401.
   */
  readonly apply: (node: NodeIdentity, body: string, accepted: () => boolean) => Promise<Response>;
  /** `GET /api/v1/runs/<run>`, with the path's run as it was sent. */
  readonly run: (node: NodeIdentity, run: string) => Response;
  /** `GET /api/v1/state`. */
  readonly state: (node: NodeIdentity) => Response;
};

/**
 * The plan and the apply as the Hub's own `node apply` asks them over the serving Hub's local socket,
 * for the Node the command names: each as the CLI's request of that Node, without the grant check.
 */
export type OperatorRequests = Pick<RequestHandlers, 'plan'> & {
  readonly apply: (node: NodeIdentity, body: string) => Promise<Response>;
};

/** The requests, and the wait for the applies in flight that the Hub does before it stops. */
export type ServedRequests = RequestHandlers & {
  /** The operator's plan and apply, which skip the grant check and nothing else. */
  readonly operator: OperatorRequests;
  /**
   * Waits for each apply in flight to end, for at most the finisher's stop bound, so a push that
   * ends in time records its outcome before the database closes. An apply that reaches the push
   * after this is called pushes nothing and answers 503 `stopping`.
   */
  readonly stop: () => Promise<void>;
};

/**
 * What a request is told of a Node the checkout does not declare: unlike the Hub's own `node plan`,
 * it names no other Node, since a request answers only about the Node that sent it.
 */
export const notDeclaredDetail = 'no file under fleet/hosts declares it.';

/**
 * The detail a CLI gets for a plan the Hub failed to make. The cause can quote the Fleet
 * configuration's text, which the request does not answer, so the Hub warns with it instead.
 */
export const planningFailedDetail = "the Hub failed to make it; the Hub's log says why.";

const localPlanRequestSchema = planRequestSchema.extend({ identity: z.boolean().optional() });
const localApplyRequestSchema = applyRequestSchema.safeExtend({
  identity: z.string().startsWith('/').optional(),
});
const noFleetConfiguration = () =>
  Response.json({ code: 'no_fleet_configuration' }, { status: 503 });

const stopping = () => Response.json({ code: 'stopping' } satisfies Stopping, { status: 503 });

const notGranted = (grant: GrantName) =>
  Response.json({ code: 'not_granted', grant }, { status: 403 });

const notFound = () => Response.json({ code: 'not_found' }, { status: 404 });

const malformed = (detail: string) => Response.json({ code: 'malformed', detail }, { status: 400 });

/**
 * The effective grants of this Node in the checkout as it stands now, or `undefined` when the Hub has
 * no checkout or cannot read it, which it warns of. A Node the checkout does not declare holds none.
 */
async function readGrants(
  node: NodeIdentity,
  checkout: string | undefined,
  warn: (message: string) => void,
): Promise<readonly GrantName[] | undefined> {
  if (checkout === undefined) {
    return undefined;
  }
  try {
    if (!isRepo(checkout)) {
      throw new Error('it holds no fleet/hosts folder.');
    }
    const fleet = await loadFleet(checkout);
    const host = fleet.hosts.find((candidate) => candidate.name === node);
    return host ? await composeGrants(checkout, host) : [];
  } catch (error) {
    warn(
      `The Hub cannot read its Fleet configuration at ${checkout}, so it answers the CLI's plan and apply that it has none: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * The CLI's requests over the Hub's database and its checkout of the Fleet configuration. Plan and
 * apply answer 503 `no_fleet_configuration` when the Hub has no checkout or cannot read it, which
 * it warns of before any grant check. Apply then answers 403 `not_granted` to a Node without
 * the `apply` grant, and 400 `malformed` to a body it cannot take. The operator's apply is the same
 * apply without the grant check, so `node apply` gets the plan, digest, refusals, push and sudo
 * rules a CLI on that Node would get. Apply plans again and
 * pushes nothing when the request names a digest the new plan does not have, or when the
 * Node's state moves before the push; either answers the plan as it is now. The push is the
 * Hub's: it is never given a signal of the request, so a caller that goes away does not stop it.
 * The run read answers 404 for a run of another Node, and for one the Hub does not hold. `stop`
 * waits for the applies in flight, as the finisher's `stop` does, and an apply that reaches the
 * push after it pushes nothing and answers 503 `stopping`.
 */
export function requestHandlers(settings: RequestSettings): ServedRequests {
  const { checkout, database, now, pushLocks, pusher } = settings;
  const inFlight = new Set<Promise<Response>>();
  // Set by `stop`: an apply pushes nothing after it, since the database may close under the push.
  let stopped = false;
  const behindOf = (node: NodeIdentity) => behindStore(database).get(node) ?? null;

  // Plans for `node`, which the caller has checked the Hub can plan for.
  const planFor = async (node: NodeIdentity, from: string, request: PlanRequest) => {
    const planned = await planNode(
      {
        checkout: from,
        database,
        now,
        ...(settings.formulas === undefined ? {} : { formulas: settings.formulas }),
      },
      node,
      'operator',
      request,
    );
    if (planned.kind === 'refused' && planned.refusal.kind === 'planning-failed') {
      settings.warn(`The Hub could not plan for ${node}: ${planned.refusal.detail}`);
      return { ...planned, refusal: { ...planned.refusal, detail: planningFailedDetail } };
    }
    return planned.kind === 'refused' && planned.refusal.kind === 'not-declared'
      ? { ...planned, refusal: { ...planned.refusal, detail: notDeclaredDetail } }
      : planned;
  };

  // `accepted` is absent for the operator's apply, which no credential carries and no grant limits.
  const apply = async (
    node: NodeIdentity,
    text: string,
    accepted?: () => boolean,
  ): Promise<Response> => {
    const granted = accepted !== undefined;
    if (stopped) {
      return stopping();
    }
    const grants = await readGrants(node, checkout, settings.warn);
    if (checkout === undefined || grants === undefined) {
      return noFleetConfiguration();
    }
    if (granted && !grants.includes('apply')) {
      return notGranted('apply');
    }
    const body = readBody(
      text === '' ? '{}' : text,
      granted ? applyRequestSchema : localApplyRequestSchema,
      'The request',
      'the Hub',
    );
    if (body.kind === 'malformed') {
      return malformed(body.detail);
    }
    const { approveJobs, sudoPassword } = body.value;
    const identity =
      !granted && 'identity' in body.value && typeof body.value.identity === 'string'
        ? body.value.identity
        : undefined;
    const request = {
      approveJobs,
      identity: identity !== undefined,
      sudo: sudoPassword !== undefined,
    };
    const planned = await planFor(node, checkout, request);
    // The plan took a while, and what follows can mark the Node behind without a push.
    if (accepted?.() === false) {
      return unauthenticated();
    }
    if (planned.kind === 'refused') {
      return Response.json({
        behind: behindOf(node),
        node,
        outcome: 'refused',
        refusal: planned.refusal,
      } satisfies ApplyAnswer);
    }
    const { plan } = planned;
    const digest = planDigest(plan);
    const shown = { digest, node, plan: planView(plan) };
    if (body.value.digest !== undefined && body.value.digest !== digest) {
      return Response.json({
        ...shown,
        behind: behindOf(node),
        outcome: 'plan-changed',
      } satisfies ApplyAnswer);
    }
    if (needsNetworkApproval(plan) && !body.value.approveNetwork) {
      return Response.json({
        ...shown,
        behind: behindOf(node),
        outcome: 'not-pushed',
        refusal: {
          detail:
            'Use a current client and explicitly approve the reviewed network plan with --digest.',
          kind: 'malformed',
        },
      } satisfies ApplyAnswer);
    }
    if (stopped) {
      return stopping();
    }
    const context: ApplyContext = {
      // Asked again just before the push: `stop`, or the end of the pairing, may come while the Hub
      // withdraws an unanswered run.
      admit: () => !stopped && accepted?.() !== false,
      approveNetwork: body.value.approveNetwork,
      checkout,
      database,
      identity,
      now,
      pushLocks,
      pusher,
      recovery: settings.recovery,
      ...(settings.formulas === undefined ? {} : { formulas: settings.formulas }),
    };
    const result = await applyPlan(context, plan, sudoPassword);
    if (result.kind !== 'pushed' && accepted?.() === false) {
      return unauthenticated();
    }
    const behind = behindOf(node);
    if (result.kind === 'not-pushed' && result.refusal.kind === 'state-moved') {
      // A report landed after the digest check, so the plan compared is no longer the Node's: the
      // caller is shown the new one, as for a digest that differs, and nothing was pushed.
      const again = await planFor(node, checkout, request);
      return Response.json(
        again.kind === 'refused'
          ? ({ behind, node, outcome: 'refused', refusal: again.refusal } satisfies ApplyAnswer)
          : ({
              behind,
              digest: planDigest(again.plan),
              node,
              outcome: 'plan-changed',
              plan: planView(again.plan),
            } satisfies ApplyAnswer),
      );
    }
    switch (result.kind) {
      case 'not-admitted': {
        return stopping();
      }
      case 'nothing-to-do': {
        return Response.json({
          ...shown,
          behind,
          outcome: 'nothing-to-do',
        } satisfies ApplyAnswer);
      }
      case 'all-held': {
        return Response.json({
          ...shown,
          behind,
          held: result.held,
          outcome: 'held',
        } satisfies ApplyAnswer);
      }
      case 'pushed': {
        return Response.json({
          ...shown,
          behind,
          held: result.held,
          outcome: 'pushed',
          run: result.run,
        } satisfies ApplyAnswer);
      }
      case 'not-pushed': {
        return Response.json({
          ...shown,
          behind,
          outcome: 'not-pushed',
          refusal: result.refusal,
        } satisfies ApplyAnswer);
      }
      default: {
        return result satisfies never;
      }
    }
  };

  // Each apply is in flight until it answers, so `stop` waits for it.
  const tracked = async (work: Promise<Response>): Promise<Response> => {
    inFlight.add(work);
    try {
      return await work;
    } finally {
      inFlight.delete(work);
    }
  };

  const plan = async (node: NodeIdentity, text: string, local = false): Promise<Response> => {
    const grants = await readGrants(node, checkout, settings.warn);
    if (checkout === undefined || grants === undefined) {
      return noFleetConfiguration();
    }
    const body = readBody(
      text === '' ? '{}' : text,
      local ? localPlanRequestSchema : planRequestSchema,
      'The request',
      'the Hub',
    );
    if (body.kind === 'malformed') {
      return malformed(body.detail);
    }
    const planned = await planFor(node, checkout, body.value);
    const behind = behindOf(node);
    return Response.json(
      planned.kind === 'refused'
        ? ({ behind, node, outcome: 'refused', refusal: planned.refusal } satisfies PlanAnswer)
        : ({
            behind,
            digest: planDigest(planned.plan),
            node,
            outcome: 'planned',
            plan: planView(planned.plan),
          } satisfies PlanAnswer),
    );
  };

  return {
    apply: async (node, text, accepted) => tracked(apply(node, text, accepted)),

    operator: {
      apply: async (node, text) => tracked(apply(node, text)),
      plan: async (node, text) => plan(node, text, true),
    },

    plan,

    run: (node, text) => {
      const run = runIdentitySchema.safeParse(text);
      const record = run.success ? runStore(database).get(run.data) : undefined;
      if (record?.node !== node) {
        return notFound();
      }
      return Response.json(record satisfies RunRecord);
    },

    state: (node) => {
      const report = lastReports(database).get(node);
      const stored = nodeStateStore(database).get(node);
      const drift = driftStore(database).get(node);
      const packages = capturedPackages.safeParse(stored?.state.packages);
      const update = updateStanding(updateStore(database).get(node));
      const networkHold = networkHoldView(database, node);
      const unscheduledJobs = (readJobs(database, node, settings.now()) ?? [])
        .filter(({ status }) => status === 'not-scheduled')
        .map(({ name }) => name);
      return Response.json({
        ...(packages.success ? { packages: packages.data.data } : {}),
        behind: behindOf(node),
        ...(drift === undefined ? {} : { drift }),
        ...(update === undefined ? {} : { update }),
        lastReport:
          report === undefined
            ? null
            : {
                heardAt: report.heardAt,
                home: report.home,
                intervalSeconds: report.intervalSeconds,
                platform: report.platform,
                problem: report.problem,
                versions: report.versions,
              },
        ...(networkHold === undefined ? {} : { networkHold }),
        node,
        providers: sourceOutcomes(stored?.state ?? {}),
        runs: runStore(database).latest(node, stateRunsLimit),
        ...(unscheduledJobs.length === 0 ? {} : { unscheduledJobs }),
      } satisfies StateAnswer);
    },

    stop: async () => {
      stopped = true;
      // An apply that does not end in time is left: it fails against the closed database, and the
      // Hub holds its pending run as unanswered when it next starts.
      await within(Promise.allSettled(inFlight), defaultStopBoundMs);
    },
  };
}
