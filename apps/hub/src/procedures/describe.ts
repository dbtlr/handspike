import { networkDetail } from '../database/network-hold.js';
import type { NetworkHold } from '../database/network-hold.js';
import type { ProcedureRunRecord, RecordedStep } from '../database/procedures.js';
import type { RunRecord } from '../database/runs.js';
import { stepDigest } from './plan.js';
import type { ComposedProcedure } from './plan.js';

// The sentences that say why a procedure stopped.

type Before = ProcedureRunRecord['stages'][number];
type After = ComposedProcedure['stages'][number];

function stageChanges(before: Before, after: After): string[] {
  const { name } = after;
  const was = new Map(before.nodes.map(({ node, steps }) => [node, steps]));
  const is = new Map(after.nodes.map(({ node, steps }) => [node, steps]));
  const joined = [...is.keys()].filter((node) => !was.has(node));
  const left = [...was.keys()].filter((node) => !is.has(node));
  const changed = [...is].flatMap(([node, steps]) => {
    const approved = was.get(node);
    if (approved === undefined) {
      return [];
    }
    if (
      approved.map((step) => step.name).join('\n') !== steps.map((step) => step.name).join('\n')
    ) {
      return [`the steps of stage ${name} changed on ${node}`];
    }
    return steps
      .filter((step, index) => stepDigest(step) !== approved[index]?.digest)
      .map((step) => `step ${step.name} of stage ${name} changed on ${node}`);
  });
  return [
    ...(joined.length > 0 ? [`stage ${name} now selects ${joined.join(', ')}`] : []),
    ...(left.length > 0 ? [`stage ${name} no longer selects ${left.join(', ')}`] : []),
    ...changed,
  ];
}

/** What the folder now says differently from the approval of `record`. */
export function describeChange(record: ProcedureRunRecord, now: ComposedProcedure): string {
  const [was, is] = [record.stages, now.stages].map((stages) =>
    stages.map(({ name }) => name).join(', '),
  );
  const changes =
    was === is
      ? now.stages.flatMap((stage, index) => stageChanges(record.stages[index]!, stage))
      : [`its stages are now ${String(is)}, and were ${String(was)}`];
  return `The Fleet configuration changed since the approval: ${changes.length > 0 ? changes.join('; ') : 'the plan is another one'}`;
}

/** Why the work of a stage on one Node, which ended, did not complete. */
export function describeNodeFailure(
  steps: readonly RecordedStep[],
  { node, operations, outcome }: Pick<RunRecord, 'node' | 'operations' | 'outcome'>,
  hold: NetworkHold | null,
): string {
  // The operations are the steps, in the same order.
  const position = operations.findIndex(({ status }) => status !== 'completed');
  const failed = operations[position];
  const step = steps[position];
  const what = `${step?.action === true ? 'action' : 'step'} ${step?.name ?? String(position + 1)}`;
  const recovery =
    hold === null ? '' : `. ${node} has a network recovery hold. ${networkDetail(hold)}`;
  if (failed?.status === 'failed' && failed.outcomeUnknown) {
    const next =
      step?.action === true
        ? `Its outcome is unknown, and nothing runs it again. Check ${node} before you start again`
        : 'On the next run its check tells whether its work was done';
    const cause =
      outcome === 'lost' ? `the Hub lost the log of ${node}` : `the Agent of ${node} restarted`;
    return `${cause} during ${what}. ${next}${recovery}`;
  }
  if (failed?.status === 'failed' && !failed.neverRan) {
    return `${what} failed on ${node}: ${failed.detail ?? 'no detail'}${recovery}`;
  }
  return `${node} did not start ${what}: ${failed?.detail ?? 'no detail'}${recovery}`;
}
