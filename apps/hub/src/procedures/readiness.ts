import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import { procedureDown, procedureStep } from '@handspike/engine/formulas/procedures.js';
import { packageObservation } from '@handspike/engine/packages/schema.js';
import { selectionDigest } from '@handspike/engine/packages/selection.js';
import { observed } from '@handspike/engine/plan/types.js';

import { observationsFromState } from '../apply/observations.js';
import { networkDetail, networkHold } from '../database/network-hold.js';
import { nodeStates } from '../database/node-list.js';
import { procedureStore } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { lastReports, nodeStateStore } from '../database/stores.js';
import { updateStore } from '../database/updates.js';

// Whether a Node can take part in a procedure run, read from the Hub's database.

type Context = { readonly database: Database; readonly version: string };

/** Why the Agent of `node` cannot carry out a procedure's steps, as its last report says. */
function agentProblem({ database, version }: Context, node: NodeIdentity): string | undefined {
  const report = lastReports(database).get(node);
  const update = `Update it with handspike-hub node update ${node}`;
  if (report !== undefined && report.versions.agent !== version) {
    return `${node}'s Agent is at version ${report.versions.agent} and the Hub at ${version}, so it cannot run a procedure's steps. ${update}`;
  }
  const holds = [procedureStep, procedureDown].every((formula) =>
    report?.formulas.some(
      ({ name, version: at }) => name === formula.name && at === formula.version,
    ),
  );
  return holds ? undefined : `${node}'s Agent cannot run a procedure's steps. ${update}`;
}

/** Says that `node` is not Ready, and what it is, or `undefined` when it is Ready. */
export function notReady(
  database: Database,
  node: NodeIdentity,
  states = nodeStates(database, new Date().toISOString()),
): string | undefined {
  const state = states.get(node)?.state ?? 'unpaired';
  return state === 'ready'
    ? undefined
    : `${node} is not Ready: it is ${state === 'pair-again' ? 'to pair again' : state}`;
}

/**
 * Says that a run or a rollback of `procedure` is still going, which keeps another from starting, on
 * whatever Nodes: both would work on the one attempt.
 */
export function stillGoing(database: Database, procedure: string): string | undefined {
  const kind = procedureStore(database).going(procedure);
  return (
    kind &&
    `A ${kind} of ${procedure} is still going. handspike-hub procedure status ${procedure} shows it.`
  );
}

/**
 * What each of `nodes` would have a procedure's start refused for, one sentence for each problem. The
 * run can finish without the Nodes of `mayMiss`, so those need not be Ready.
 */
export function startProblems(
  context: Context,
  nodes: readonly NodeIdentity[],
  mayMiss: ReadonlySet<NodeIdentity> = new Set(),
): string[] {
  const { database } = context;
  const states = nodeStates(database, new Date().toISOString());
  const store = procedureStore(database);
  const problemsOf = (node: NodeIdentity): readonly (string | undefined)[] => {
    const busy = store.busy(node);
    const unsettled = store.unsettled(node);
    const hold = networkHold(database, node);
    return [
      mayMiss.has(node)
        ? undefined
        : (notReady(database, node, states) ?? agentProblem(context, node)),
      // The hold of a change still at work ends with its run, which its stage waits for.
      hold === null || hold.run === runStore(database).inProgress(node)?.run
        ? undefined
        : `${node} has a network recovery hold. ${networkDetail(hold).replace(/\.$/u, '')}`,
      busy === undefined ? undefined : `${node} is in a run of ${busy} that is still going`,
      // The run of a procedure still going has not ended either, which the line above says.
      busy !== undefined || unsettled === undefined
        ? undefined
        : `${node} has not reported how run ${unsettled} of an earlier procedure ended`,
    ];
  };
  return [...new Set(nodes)]
    .flatMap(problemsOf)
    .flatMap((problem) => (problem === undefined ? [] : [`${problem}.`]));
}

/**
 * What a stage still waits for on `node`, or `undefined` when the stage can be sent: the Node Ready
 * with an Agent that can run its steps, no run in progress and no update under way.
 */
export function waitsFor(context: Context, node: NodeIdentity): string | undefined {
  const { database } = context;
  if (nodeStates(database, new Date().toISOString()).get(node)?.state !== 'ready') {
    return `${node} was not Ready`;
  }
  const agent = agentProblem(context, node);
  if (agent !== undefined) {
    return agent;
  }
  const run = runStore(database).inProgress(node);
  if (run !== undefined) {
    return `${node} had run ${run.run} in progress`;
  }
  const update = updateStore(database).get(node)?.state;
  return update === 'step-1' || update === 'step-2' ? `${node} was being updated` : undefined;
}

/**
 * Says that the package capture of `node` is from before the folder changed what it selects of a
 * manager whose packages `stage` lists there, or `undefined` when it is not. Every change to those
 * packages waits for a new capture, which the Node's check-ins bring.
 */
export function oldPackageCapture(
  { database }: Pick<Context, 'database'>,
  node: NodeIdentity,
  stage: ListedStage,
): string | undefined {
  const { composed, declared, listed } = stage.nodes.get(node)!;
  const managers = new Set(
    [...listed.keys()].flatMap((thing) => {
      const declaration = declared.get(thing);
      return declaration?.kind === 'package' ? [declaration.value.manager] : [];
    }),
  );
  if (managers.size === 0) {
    return undefined;
  }
  const state = observationsFromState(nodeStateStore(database).get(node)?.state ?? {}, []);
  const data = state.kind === 'observations' ? observed(state.observations, 'packages') : undefined;
  const capture = packageObservation.safeParse(data).data;
  // A manager the Agent does not report has no selection, and no wait brings one.
  const under = {
    apt: capture?.apt?.selection,
    brew: capture?.selection,
    mise: capture?.mise?.selection,
  };
  return [...managers].some(
    (manager) =>
      under[manager] !== undefined &&
      under[manager] !== selectionDigest(composed.packages, manager),
  )
    ? `${node} had not captured its packages since the folder changed them`
    : undefined;
}
