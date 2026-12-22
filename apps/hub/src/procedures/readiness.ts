import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { procedureStep } from '@handspike/engine/formulas/procedures.js';

import { networkDetail, networkHold } from '../database/network-hold.js';
import { nodeStates } from '../database/node-list.js';
import { procedureStore } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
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
  const holds = report?.formulas.some(
    ({ name, version: at }) => name === procedureStep.name && at === procedureStep.version,
  );
  return holds === true ? undefined : `${node}'s Agent cannot run a procedure's steps. ${update}`;
}

/** What each of `nodes` would have a procedure's start refused for, one sentence for each problem. */
export function startProblems(context: Context, nodes: readonly NodeIdentity[]): string[] {
  const { database } = context;
  const states = nodeStates(database, new Date().toISOString());
  const store = procedureStore(database);
  const problemsOf = (node: NodeIdentity): readonly (string | undefined)[] => {
    const state = states.get(node)?.state ?? 'unpaired';
    const busy = store.busy(node);
    const unsettled = store.unsettled(node);
    const hold = networkHold(database, node);
    return [
      state === 'ready'
        ? agentProblem(context, node)
        : `${node} is not Ready: it is ${state === 'pair-again' ? 'to pair again' : state}`,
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
