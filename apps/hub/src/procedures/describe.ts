import { thingsOfId } from '@handspike/engine/plan/declarations.js';

import type { StepOnNode } from '../database/attempts.js';
import { networkDetail } from '../database/network-hold.js';
import type { NetworkHold } from '../database/network-hold.js';
import type {
  ProcedureRunRecord,
  RecordedDown,
  RecordedListed,
  RecordedStep,
  RollbackRecord,
} from '../database/procedures.js';
import type { RunRecord } from '../database/runs.js';
import type { ComposedDowns } from './downs.js';
import { earlierSteps, stepDigest } from './plan.js';
import type { ComposedProcedure } from './plan.js';

// The sentences that say why a procedure stopped.

/**
 * A problem with a Fleet file without the file's text. A YAML problem quotes the file from its first
 * line break on. The record outlives that text, which can hold a secret, so it keeps only the file,
 * the problem and its place.
 */
export const withoutSource = (message: string): string => message.replace(/:?\n[^]*$/u, '');

type Before = ProcedureRunRecord['stages'][number];
type After = ComposedProcedure['stages'][number];

function stageChanges(before: Before, after: After): string[] {
  const { name } = after;
  const was = new Map(before.nodes.map(({ node, steps }) => [node, steps]));
  const is = new Map(after.nodes.map(({ node, steps }) => [node, steps]));
  const joined = [...is.keys()].filter((node) => !was.has(node));
  const left = [...was.keys()].filter((node) => !is.has(node));
  const lists = new Map(after.nodes.map(({ listed, node }) => [node, listed]));
  const relisted = before.nodes.flatMap(({ listed: approved = [], node }) => {
    const texts = new Map(lists.get(node)?.map(({ text, thing }) => [thing, text]));
    const listed =
      approved.length === texts.size && approved.every(({ thing }) => texts.has(thing));
    return lists.has(node) && !listed
      ? [`what stage ${name} lists changed on ${node}`]
      : approved
          .filter(({ text, thing }) => texts.has(thing) && texts.get(thing) !== text)
          .map((each) => `${each.name} of stage ${name} changed on ${node}`);
  });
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
    ...relisted,
  ];
}

const earlierKey = ({ node, stage, step }: StepOnNode) => JSON.stringify([stage, node, step]);

// What changed of the steps that earlier runs left in place, which a rollback would reach.
function earlierChanges(before: ProcedureRunRecord['earlier'], now: ComposedProcedure): string[] {
  const is = new Map(earlierSteps(now.earlier).map((each) => [earlierKey(each), each.down]));
  return before
    .filter((each) => is.get(earlierKey(each)) !== each.down)
    .map(
      ({ node, stage, step }) =>
        `the down of step ${step} of stage ${stage}, which an earlier run left in place on ${node}, changed`,
    );
}

/** What the folder now says differently from the approval of `record`. */
export function describeChange(record: ProcedureRunRecord, now: ComposedProcedure): string {
  const [was, is] = [record.stages, now.stages].map((stages) =>
    stages.map(({ name }) => name).join(', '),
  );
  const changes = [
    ...(was === is
      ? now.stages.flatMap((stage, index) => stageChanges(record.stages[index]!, stage))
      : [`its stages are now ${String(is)}, and were ${String(was)}`]),
    ...earlierChanges(record.earlier, now),
    ...(record.onFailure === undefined || record.onFailure === now.onFailure
      ? []
      : [`a failed step now means ${now.onFailure}, and meant ${record.onFailure}`]),
  ];
  return `The Fleet configuration changed since the approval: ${changes.length > 0 ? changes.join('; ') : 'the plan is another one'}`;
}

/** What the folder now says differently of the downs of `record`, or `undefined` for nothing. */
export function describeDownChange(
  { stages }: Pick<RollbackRecord, 'stages'>,
  now: ComposedDowns,
): string | undefined {
  const is = new Map(
    now.stages.flatMap(({ name, nodes }) =>
      nodes.flatMap(({ downs, node }) =>
        downs.map(
          ({ inputs }) =>
            [earlierKey({ node, stage: name, step: inputs.name }), stepDigest(inputs)] as const,
        ),
      ),
    ),
  );
  const changed = stages.flatMap(({ name, nodes }) =>
    nodes.flatMap(({ downs, node }) =>
      downs
        .filter(
          (down) => is.get(earlierKey({ node, stage: name, step: down.name })) !== down.digest,
        )
        .map((down) => `the down of step ${down.name} of stage ${name} changed on ${node}`),
    ),
  );
  return changed.length === 0
    ? undefined
    : `The Fleet configuration changed since the approval: ${changed.join('; ')}`;
}

/** Why the work of a stage on one Node, which ended, did not complete. */
export function describeNodeFailure(
  steps: readonly RecordedStep[],
  { node, operations }: Pick<RunRecord, 'node' | 'operations'>,
  hold: NetworkHold | null,
  /**
   * Names the operation at a position, a step by default, and says what follows from an unknown
   * outcome.
   */
  { nameOf, next }: { nameOf?: (position: number) => string; next?: string } = {},
): string {
  // The operations are the steps, in the same order.
  const position = operations.findIndex(({ status }) => status !== 'completed');
  const failed = operations[position];
  const step = steps[position];
  const what =
    nameOf?.(position) ??
    `${step?.action === true ? 'action' : 'step'} ${step?.name ?? String(position + 1)}`;
  const recovery =
    hold === null ? '' : `. ${node} has a network recovery hold. ${networkDetail(hold)}`;
  if (failed?.status === 'failed' && failed.outcomeUnknown) {
    const advice =
      next ??
      (step?.action === true
        ? `Nothing runs it again. Check ${node} before you start again`
        : `Check ${node} before you start again. On the next run its check tells whether its work was done`);
    const detail = failed.detail?.replace(/\.+$/u, '') ?? 'no detail';
    return `the outcome of ${what} on ${node} is unknown: ${detail}. ${advice}${recovery}`;
  }
  if (failed?.status === 'failed' && !failed.neverRan) {
    return `${what} failed on ${node}: ${failed.detail ?? 'no detail'}${recovery}`;
  }
  return `${node} did not start ${what}: ${failed?.detail ?? 'no detail'}${recovery}`;
}

/** The name of the listed declaration an operation carries out, or its id for a read outside the list. */
export function listedName(listed: readonly RecordedListed[], id: string): string {
  const things = thingsOfId(id);
  return listed.find(({ thing }) => things.includes(thing))?.name ?? id;
}

const rank = ({ outcomeUnknown, status }: RunRecord['operations'][number]) =>
  outcomeUnknown ? 2 : Number(status === 'failed');

/** Why a rollout stage's part for one Node, which ended, did not complete. */
export function describePartFailure(
  listed: readonly RecordedListed[],
  run: Pick<RunRecord, 'node' | 'operations'>,
  hold: NetworkHold | null,
): string {
  // Independent operations go on past a failure, so the first one short of its end may only have
  // waited for the one that failed. An unknown outcome comes first: the operator must check it.
  const operations = run.operations.toSorted((a, b) => rank(b) - rank(a));
  return describeNodeFailure([], { ...run, operations }, hold, {
    nameOf: (position) => listedName(listed, operations[position]?.id ?? ''),
  });
}

/** Why the downs of a stage on one Node, which ended, did not all complete. */
export const describeDownFailure = (
  downs: readonly RecordedDown[],
  run: Pick<RunRecord, 'node' | 'operations'>,
  hold: NetworkHold | null,
): string =>
  describeNodeFailure([], run, hold, {
    nameOf: (position) => `the down of ${downs[position]?.name ?? String(position + 1)}`,
    next: `Nothing runs it again without a new approval. Check ${run.node} before you roll back again`,
  });
