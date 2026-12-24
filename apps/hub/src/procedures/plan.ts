import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { NetworkChecks } from '@handspike/api/run.js';
import { redactText, redactValue } from '@handspike/engine/capture/redact.js';
import {
  failureChoice,
  isRollout,
  loadProcedure,
  selects,
  stageNodes,
  stageSteps,
} from '@handspike/engine/fleet/procedures.js';
import type { FailureChoice, Procedure } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import { operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { procedureDown, procedureStep } from '@handspike/engine/formulas/procedures.js';
import { composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { ProcedureDownInputs, ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import { escapeControlCharacters } from '@loomcli/core';
import { z } from 'zod';

import { attemptToContinue, attemptWork, latestRecorded } from '../database/attempts.js';
import type { AttemptWork, ProcedureRunIdentity, RecordedMachine } from '../database/attempts.js';
import { networkChecksFor } from '../database/network-hold.js';
import { isPaired } from '../database/pairing.js';
import { procedureStore } from '../database/procedures.js';
import type { ProcedureRunRecord, RecordedEarlier } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import { listedThings, sameStage } from '../rollouts/gate.js';
import type { ListedThing } from '../rollouts/gate.js';
import { composeDowns, redactedByName } from './downs.js';
import type { ComposedDowns, LeftStep } from './downs.js';
import { describeListed, listedNetworkProblem, missingSudo, previewPart } from './listed.js';
import type { ShownListed } from './listed.js';
import {
  decidedMachines,
  describeDecided,
  describeUndecided,
  undecidedNodes,
  withoutEarlierMachines,
} from './machines.js';
import type { MachineChoices } from './machines.js';
import {
  networkProblem,
  ProcedureRefusedError,
  sizeProblem,
  stageOperations,
} from './operations.js';
import { notReady, startProblems, stillGoing } from './readiness.js';
import { describeInputs } from './status.js';

// The plan of a procedure run: the stages it covers, the Nodes each selects and each step as its
// Node receives it. The digest binds only what the folder and the operator say, what a rollout stage
// released last, what earlier runs of the attempt left in place, the pairing of each Node the operator
// said a machine of, and the run or rollback of the procedure recorded last, so an approval is good for
// one start. Nothing else the Hub observes of a
// Node changes it.

export type ProcedureRequest = {
  readonly procedure: string;
  /** The value of each input, by name. */
  readonly inputs: ReadonlyMap<string, string>;
  /** The stage to start from; the first when `undefined`. */
  readonly from: string | undefined;
  /** What the operator chose that a failed step does; the procedure's file says it when absent. */
  readonly onFailure?: FailureChoice | undefined;
  /** What the operator said of Nodes paired again since the attempt that the run continues. */
  readonly machines?: MachineChoices | undefined;
};

type NodeSteps = {
  readonly node: NodeIdentity;
  /** The steps as the Node receives them, with their true input values. */
  readonly steps: readonly ProcedureStepInputs[];
  /** The same steps filled in with redacted inputs and variables, to show. */
  readonly shown: readonly ProcedureStepInputs[];
  /** What a rollout stage lists for the Node, in place of steps. */
  readonly listed: readonly ListedThing[];
};

/** What the folder says a run is: the stages it covers, from the one it starts at. */
export type ComposedProcedure = {
  readonly digest: string;
  readonly from: string;
  /** Every stage of the procedure in the order written, those the run skips included. */
  readonly order: readonly string[];
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: readonly NodeSteps[];
    /** Set for a stage that rolls out declarations. */
    readonly rollout?: ListedStage;
    /** The Nodes a stage before it selects, one the run skips included. */
    readonly follows: ReadonlySet<string>;
  }[];
  /** What a failed step does. */
  readonly onFailure: FailureChoice;
  /** The attempt that the run continues, or `undefined` when it starts a new one. */
  readonly continues: ProcedureRunIdentity | undefined;
  /** The run or rollback of the procedure recorded last before this run, which the digest binds. */
  readonly after: ProcedureRunIdentity | undefined;
  /** What a rollback would do with the steps that earlier runs of the attempt left in place. */
  readonly earlier: ComposedDowns;
  /** What the operator said of Nodes paired again since, which the digest binds. */
  readonly machines: readonly RecordedMachine[];
  /** The Nodes the run would act on that the operator has yet to decide on. */
  readonly undecided: readonly NodeIdentity[];
  /** The steps with a down that a rollback could run, in a stage before a rollout stage. */
  readonly beforeRollout: readonly { readonly stage: string; readonly step: string }[];
  /** Every rollout stage of the fleet, as this reading of the folder has them. */
  readonly rollouts: readonly ListedStage[];
};

const inputValues = z.record(z.string(), z.string());

export const sha256 = (value: unknown): string =>
  new Bun.CryptoHasher('sha256').update(canonicalJson(value)).digest('hex');

/** Identifies one step, or one down, as its Node receives it, to say later which one changed. */
export const stepDigest = (step: ProcedureStepInputs | ProcedureDownInputs): string => sha256(step);

/** The steps that earlier runs left in place, as the approval of a run binds them. */
export const earlierSteps = ({ left, stages }: ComposedDowns): RecordedEarlier[] => [
  ...stages.flatMap(({ name: stage, nodes }) =>
    nodes.flatMap(({ downs, node }) =>
      downs.map(({ inputs, unknown }) => ({
        ...(unknown !== undefined && { unknown }),
        action: inputs.check === undefined,
        down: stepDigest(inputs),
        node,
        stage,
        step: inputs.name,
      })),
    ),
  ),
  ...left.map((each) => ({ ...each, down: null })),
];

/** What the operator said of machines, as a digest binds it: absent when there was nothing to say. */
export const boundMachines = (machines: readonly RecordedMachine[]) =>
  machines.length > 0 && { machines };

/** The downs as a digest binds them: each as its Node receives it, with the mark the plan shows. */
export const boundDowns = (stages: ComposedDowns['stages']) =>
  stages.map(({ name, nodes }) => ({
    name,
    nodes: nodes.map(({ downs, node }) => ({
      downs: downs.map(({ inputs, unknown = null }) => ({ inputs, unknown })),
      node,
    })),
  }));

// A rollback leaves what a rollout stage released, whatever it takes back in the stages before it.
function downsBeforeRollout(
  { stages }: Procedure,
  start: number,
  earlier: ComposedDowns,
): ComposedProcedure['beforeRollout'] {
  const last = stages.findLastIndex(isRollout);
  const inPlace = new Set(
    earlier.stages.flatMap(({ name, nodes }) =>
      nodes.flatMap(({ downs }) => downs.map(({ inputs }) => `${name}.${inputs.name}`)),
    ),
  );
  return stages.slice(0, Math.max(last, 0)).flatMap((stage, index) =>
    isRollout(stage)
      ? []
      : stage.steps
          .filter(({ down }) => down !== undefined)
          .filter(({ name }) => index >= start || inPlace.has(`${stage.name}.${name}`))
          .map(({ name }) => ({ stage: stage.name, step: name })),
  );
}

function checkInputs(declared: readonly string[], { inputs, procedure }: ProcedureRequest) {
  const problems = [
    ...[...inputs.keys()]
      .filter((name) => !declared.includes(name))
      .map((name) => `${name} is not one of its inputs`),
    ...declared
      .filter((name) => !inputs.has(name))
      .map((name) => `its input ${name} has no value. Give one with --with ${name}=<value>`),
  ];
  if (problems.length > 0) {
    throw new ProcedureRefusedError(`${procedure} cannot run: ${problems.join('; ')}.`);
  }
}

// What the stage released last tells what its Nodes are to lose, which the folder no longer says.
function composeRollout(
  database: Database,
  rollouts: readonly ListedStage[],
  procedure: string,
  name: string,
) {
  const rollout = rollouts.find((each) => sameStage(each, { procedure, stage: name }))!;
  const nodes = [...listedThings(rollout, releaseStore(database).of(rollout))].map(
    ([node, things]) => ({
      listed: things.filter(({ apart }) => !apart),
      node: nodeIdentitySchema.parse(node),
      shown: [],
      steps: [],
    }),
  );
  return { name, nodes, rollout };
}

/**
 * Reads the procedure from the folder and fills in the stages the run covers for each Node they
 * select. Checks the whole file, but selects Nodes and fills in steps only from the stage the run
 * starts at. Composes the downs of the steps that earlier runs of the attempt left in place, for a
 * run started now, or for `recorded` as its approval had them. Throws for whatever makes the
 * procedure impossible to run as written.
 */
export async function composeProcedure(
  { checkout, database }: Pick<PlanSettings, 'checkout' | 'database'>,
  request: ProcedureRequest,
  recorded?: Pick<ProcedureRunRecord, 'earlier' | 'identity' | 'machines'>,
): Promise<ComposedProcedure> {
  const { from, inputs, procedure: name } = request;
  const continues = attemptToContinue(database, name);
  const after = latestRecorded(database, name, recorded?.identity);
  // What a run still going was approved for is not asked again: it stops when a pairing it uses ends.
  const work: AttemptWork =
    recorded !== undefined || continues === undefined
      ? { inPlace: [], pairedSince: new Set() }
      : attemptWork(database, continues);
  const machines = recorded?.machines ?? decidedMachines(database, work, request.machines);
  const inPlace = recorded?.earlier ?? withoutEarlierMachines(work.inPlace, machines);
  const procedure = await loadProcedure(checkout, name);
  checkInputs(procedure.inputs, request);
  const names = procedure.stages.map((stage) => stage.name);
  const start = from === undefined ? 0 : names.indexOf(from);
  const covered = start === -1 ? [] : procedure.stages.slice(start);
  const [first] = covered;
  if (first === undefined) {
    throw new ProcedureRefusedError(
      `${name} has no stage ${String(from)} to start from. Its stages are ${names.join(', ')}.`,
    );
  }
  const fleet = await loadFleet(checkout);
  const hidden = redactedByName(inputs);
  // A list of any procedure can clash with this one's, so a rollout reads them all.
  const rollouts = procedure.stages.some(isRollout) ? await readRollouts(checkout) : [];
  const stages = await Promise.all(
    covered.map(async (stage, index) => {
      const before = procedure.stages.slice(0, start + index);
      const follows = new Set(
        fleet.hosts
          .filter((host) => before.some((each) => selects(each, host)))
          .map((host) => host.name),
      );
      return isRollout(stage)
        ? Object.assign(composeRollout(database, rollouts, name, stage.name), { follows })
        : {
            follows,
            name: stage.name,
            nodes: await Promise.all(
              stageNodes(fleet, name, stage).map(async (host) => {
                // One reading fills in both, so the plan shows what its digest approves.
                const variables = await composeNodeVariables(checkout, host);
                return {
                  listed: [],
                  node: nodeIdentitySchema.parse(host.name),
                  shown: stageSteps(redactedByName(variables), host, name, stage, hidden),
                  steps: stageSteps(variables, host, name, stage, inputs),
                };
              }),
            ),
          };
    }),
  );
  const onFailure = failureChoice(procedure, request.onFailure);
  const downs = await composeDowns({ checkout, fleet, inputs, procedure }, inPlace);
  const digest = sha256({
    // Absent when nothing of the procedure is recorded.
    ...(after !== undefined && { after }),
    ...boundMachines(machines),
    earlier: {
      downs: boundDowns(downs.stages),
      left: downs.left.map(({ node, stage, step }) => ({ node, stage, step })),
    },
    from: first.name,
    inputs: Object.fromEntries(inputs),
    onFailure,
    procedure: name,
    stages: stages.map((stage) => ({
      name: stage.name,
      nodes: stage.nodes.map(({ listed, node, steps }) =>
        'rollout' in stage
          ? { listed: listed.map(({ text, thing }) => ({ text, thing })), node }
          : { node, steps },
      ),
    })),
  });
  const reached = reachedNodes({ earlier: downs, onFailure, stages });
  return {
    after,
    beforeRollout: downsBeforeRollout(procedure, start, downs),
    continues,
    digest,
    earlier: downs,
    from: first.name,
    machines,
    onFailure,
    order: names,
    rollouts,
    stages,
    undecided: undecidedNodes(reached, work, machines),
  };
}

/**
 * The Nodes a run can send work to: those of its stages and, when a failed step rolls back, those with
 * a down to run for a step that earlier runs left in place.
 */
const reachedNodes = ({
  earlier,
  onFailure,
  stages,
}: Pick<ComposedProcedure, 'earlier' | 'onFailure' | 'stages'>): readonly NodeIdentity[] => [
  ...stages.flatMap(({ nodes }) => nodes.map(({ node }) => node)),
  ...(onFailure === 'rollback'
    ? earlier.stages.flatMap(({ nodes }) => nodes.map(({ node }) => node))
    : []),
];

function checkStage(
  database: Database,
  { name, nodes }: ComposedProcedure['stages'][number],
): void {
  for (const { listed, node, steps } of nodes) {
    const problem =
      networkProblem(database, node, steps) ?? listedNetworkProblem(database, node, name, listed);
    if (problem !== undefined) {
      throw new ProcedureRefusedError(`${problem}.`);
    }
    const large = sizeProblem(
      `stage ${name}`,
      node,
      stageOperations(networkChecksFor(database, node), steps),
    );
    if (large !== undefined) {
      throw new ProcedureRefusedError(`${large}.`);
    }
  }
}

/** What each step, or its down, needs of the Node's sudo rules that the Hub does not know it to allow. */
export function sudoProblems(
  database: Database,
  node: NodeIdentity,
  steps: readonly ProcedureStepInputs[],
  what: 'step' | 'down' = 'step',
): string[] {
  if (!steps.some((step) => step.elevation !== undefined || step.passwordlessSudo !== undefined)) {
    return [];
  }
  return steps.flatMap((step) => {
    const elevated = step.elevation === 'sudo' || step.elevation === 'root';
    const listed = step.passwordlessSudo ?? [];
    // Rules for the commands a `sudo` step lists stand in for full passwordless sudo.
    const missing = missingSudo(database, node, {
      commands: listed,
      full: elevated && !(step.elevation === 'sudo' && listed.length > 0),
    });
    return missing === undefined
      ? []
      : [
          `${node}: ${what === 'down' ? 'the down of ' : ''}step ${step.name} of stage ${step.stage} needs ${missing}. A procedure carries no password, so the ${what} fails if sudo asks for one.`,
        ];
  });
}

export type ShownStep = {
  readonly name: string;
  readonly description: string;
  /** Nothing can tell whether an action's work is done, so each run that reaches it repeats it. */
  readonly action: boolean;
  /** The checks that follow a step that changes the network. */
  readonly network?: NetworkChecks;
  /** The step's environment inputs as its Node receives them, redacted. */
  readonly inputs: ProcedureStepInputs['inputs'];
  readonly check?: string;
  readonly apply: string;
  /** What a rollback runs to take the step's work back. */
  readonly down?: string;
};

/** The down that a rollback would run for a step that earlier runs left in place. */
export type ShownDown = Omit<ShownStep, 'apply' | 'down'> & {
  readonly down: string;
  /** The checks of the steps above that the down reads outputs from, in the order they run. */
  readonly reads?: readonly { readonly name: string; readonly check: string }[];
  /** Set when the Hub does not know how the step's apply, or an earlier try of its down, ended. */
  readonly unknown?: 'apply' | 'down';
};

/** The downs of one stage, by Node, each in the order it runs. */
export type ShownDowns = {
  readonly name: string;
  readonly nodes: readonly { readonly node: NodeIdentity; readonly downs: readonly ShownDown[] }[];
};

/** A procedure's plan as `procedure plan` shows it: no sensitive input value is in it. */
export type ProcedurePlan = {
  readonly procedure: string;
  /** The stage the run starts from. */
  readonly from: string;
  readonly inputs: Readonly<Record<string, string>>;
  /** What a failed step does. */
  readonly onFailure: FailureChoice;
  /** What earlier runs of the attempt left in place, when the run continues one that left any. */
  readonly inPlace?: {
    /** In the order they roll back. */
    readonly stages: readonly ShownDowns[];
    /** The steps that a rollback would leave in place. */
    readonly left: readonly LeftStep[];
  };
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: readonly {
      readonly node: NodeIdentity;
      readonly steps: readonly ShownStep[];
      /** The declarations a rollout stage lists for the Node, in place of steps. */
      readonly listed?: readonly ShownListed[];
    }[];
  }[];
  readonly warnings: readonly string[];
  readonly digest: string;
};

// What a step and its down show alike.
function showCommon(
  database: Database,
  node: NodeIdentity,
  { changesNetwork, check, inputs, name }: ProcedureStepInputs,
): Pick<ShownStep, 'action' | 'check' | 'inputs' | 'name' | 'network'> {
  return {
    action: check === undefined,
    ...(check !== undefined && { check: redactText(check) }),
    inputs: Object.fromEntries(
      Object.entries(inputs).map(([key, value]) => [
        key,
        typeof value === 'string' ? String(redactValue(value, key)) : value,
      ]),
    ),
    name,
    ...(changesNetwork === true && { network: networkChecksFor(database, node) }),
  };
}

const showStep = (
  database: Database,
  node: NodeIdentity,
  step: ProcedureStepInputs,
): ShownStep => ({
  ...showCommon(database, node, step),
  apply: redactText(step.apply),
  description: describeOperation(builtInFormulas, operation(procedureStep, step)),
  ...(step.down !== undefined && { down: redactText(step.down) }),
});

/** The composed downs of each stage, to show. */
export const showDowns = (
  database: Database,
  stages: ComposedDowns['stages'],
): readonly ShownDowns[] =>
  stages.map(({ name, nodes }) => ({
    name,
    nodes: nodes.map(({ downs, node }) => ({
      downs: downs.map(({ shown, unknown }) => ({
        ...showCommon(database, node, shown),
        description: describeOperation(builtInFormulas, operation(procedureDown, shown)),
        down: redactText(shown.down),
        ...(shown.reads.length > 0 && {
          reads: shown.reads.map((read) => ({ check: redactText(read.check), name: read.name })),
        }),
        ...(unknown !== undefined && { unknown }),
      })),
      node,
    })),
  }));

export type PlanSettings = {
  readonly checkout: string;
  readonly database: Database;
  readonly version: string;
};

/** Refuses a run that some Node could not be sent as written. */
export function checkStages(database: Database, { stages }: ComposedProcedure): void {
  for (const stage of stages) {
    checkStage(database, stage);
  }
}

/**
 * The Nodes a run can finish without: those that only its last stage selects, when that stage rolls
 * out declarations. What they miss reaches them through catch-up.
 */
function mayMiss({ stages }: ComposedProcedure): ReadonlySet<NodeIdentity> {
  const last = stages.at(-1);
  const needed = new Set(
    stages.flatMap((stage) =>
      stage === last && stage.rollout !== undefined ? [] : stage.nodes.map(({ node }) => node),
    ),
  );
  return new Set(last?.nodes.flatMap(({ node }) => (needed.has(node) ? [] : [node])));
}

/**
 * The Nodes that the checks before a start cover: those of every stage and, when a failed step rolls
 * back, those where the rollback would run a down for a step that earlier runs left in place. A Node
 * that a rollback would reach is needed even where the last stage could finish without it.
 */
export function startChecks(composed: ComposedProcedure): {
  readonly nodes: readonly NodeIdentity[];
  readonly mayMiss: ReadonlySet<NodeIdentity>;
} {
  const rolledBack = reachedNodes({ ...composed, stages: [] });
  return {
    mayMiss: new Set([...mayMiss(composed)].filter((node) => !rolledBack.includes(node))),
    nodes: reachedNodes(composed),
  };
}

// The record keeps the values of the run before redacted, and a redacted value still tells another
// value apart, so this works after the store lost the true ones.
function changedInputs(
  database: Database,
  { inputs, procedure }: ProcedureRequest,
  { continues }: ComposedProcedure,
): string[] {
  const before = continues && procedureStore(database).latest(procedure)?.inputs;
  if (before === undefined) {
    return [];
  }
  const now = inputValues.parse(redactValue(Object.fromEntries(inputs)));
  const names = [...new Set([...Object.keys(now), ...Object.keys(before)])]
    .filter((name) => now[name] !== before[name])
    .toSorted();
  return names.length === 0
    ? []
    : [
        `The input values differ from those of the run before: ${names.join(', ')}. A rollback fills every down with the values of the latest run, also for the steps that earlier runs left in place.`,
      ];
}

const beforeRolloutWarnings = ({ beforeRollout }: ComposedProcedure): string[] =>
  beforeRollout.length === 0
    ? []
    : [
        `A rollback does not take back what a rollout stage released, and these steps before one declare a down: ${beforeRollout.map(({ stage, step }) => `${step} of stage ${stage}`).join(', ')}. After a rollback, the Nodes hold the released declarations beside whatever the downs restored, such as old data under new software. When a down changes something that a released declaration manages, the Node's next check-in reports it as drift, and its next apply or catch-up repairs it back.`,
      ];

/** The plan to show of a procedure composed from the folder, or the refusal of one that cannot run. */
async function viewProcedure(
  { checkout, database, version }: PlanSettings,
  request: ProcedureRequest,
  composed: ComposedProcedure,
): Promise<ProcedurePlan> {
  checkStages(database, composed);
  const each = composed.stages.flatMap(({ nodes }) => nodes);
  const { mayMiss: absent, nodes: checked } = startChecks(composed);
  const { left, stages: downs } = composed.earlier;
  const away = [...absent].flatMap((node) => {
    const problem = notReady(database, node);
    const later = isPaired(database, node)
      ? 'it catches up'
      : 'it takes what the stage released with its first apply as a Node';
    return problem === undefined
      ? []
      : [`${problem}. The last stage finishes without it, and ${later}.`];
  });
  const context = { checkout, database, stages: composed.rollouts };
  const previews = await Promise.all(
    composed.stages.map(async ({ follows, nodes, rollout }, index) => {
      const earlier = composed.stages.slice(0, index).flatMap((stage) => stage.rollout ?? []);
      return Promise.all(
        nodes.map(async ({ listed, node }) =>
          rollout === undefined
            ? undefined
            : previewPart(
                { ...context, recheckSteps: follows.has(node) },
                node,
                rollout,
                listed,
                earlier,
              ),
        ),
      );
    }),
  );
  const going = stillGoing(database, request.procedure);
  const skipped = composed.order.slice(0, composed.order.indexOf(composed.from));
  const unplaced = composed.machines.filter(({ machine }) => machine === 'new');
  return {
    digest: composed.digest,
    from: composed.from,
    ...((left.length > 0 || downs.length > 0) && {
      inPlace: { left, stages: showDowns(database, downs) },
    }),
    inputs: Object.fromEntries(redactedByName(request.inputs)),
    onFailure: composed.onFailure,
    procedure: request.procedure,
    stages: composed.stages.map(({ name, nodes }, index) => ({
      name,
      nodes: nodes.map(({ node, shown }, position) => {
        const listed = previews[index]?.[position]?.listed;
        return {
          ...(listed !== undefined && { listed }),
          node,
          steps: shown.map((step) => showStep(database, node, step)),
        };
      }),
    })),
    warnings: [
      ...(going === undefined ? [] : [going]),
      ...describeUndecided(composed.undecided),
      ...describeDecided(composed.machines),
      ...(skipped.length > 0 && unplaced.length > 0
        ? [
            `This run leaves out ${skipped.join(', ')}, which may not have run on ${unplaced.map(({ node }) => node).join(', ')} since it became a new machine. To run them there, plan without --from.`,
          ]
        : []),
      ...startProblems({ database, version }, checked, absent),
      ...away,
      ...each.flatMap(({ node, steps }) => sudoProblems(database, node, steps)),
      ...previews.flat().flatMap((preview) => preview?.warnings ?? []),
      ...beforeRolloutWarnings(composed),
      ...changedInputs(database, request, composed),
    ],
  };
}

/** Plans a procedure from the checkout. Records nothing and sends nothing. */
export async function planProcedure(
  context: PlanSettings,
  request: ProcedureRequest,
): Promise<ProcedurePlan> {
  return viewProcedure(context, request, await composeProcedure(context, request));
}

const networkText: Readonly<Record<NetworkChecks, string>> = {
  access: 'a fresh Agent connection, a successful Hub call and a fresh administrator SSH login',
  adoption: 'a fresh Agent connection, a successful Hub call and a fresh SSH login',
  agent: 'a fresh Agent connection and a successful Hub call',
};

const unknownText: Readonly<Record<NonNullable<ShownDown['unknown']>, string>> = {
  apply: 'its apply may not have run',
  down: 'its down may have run already',
};

function describeWork(
  { description, inputs, network }: Pick<ShownStep, 'description' | 'inputs' | 'network'>,
  marks: readonly string[],
): string[] {
  return [
    `    ${[description, ...marks.map((mark) => `[${mark}]`)].join(' ')}`,
    ...Object.entries(inputs).map(([key, value]) =>
      typeof value === 'string'
        ? `      ${key}=${escapeControlCharacters(value)}`
        : `      ${key} from output ${value.output} of step ${value.step}`,
    ),
    ...(network === undefined
      ? []
      : [`      changes the network, then must pass ${networkText[network]}`]),
  ];
}

const describeStep = (step: ShownStep): string[] =>
  describeWork(step, [
    ...(step.action ? ['action: every run that reaches it repeats it'] : []),
    ...(step.down === undefined ? [] : ['down: a rollback takes it back']),
  ]);

/** The downs of each stage as lines for a person. */
export const describeDowns = (stages: readonly ShownDowns[]): string[] =>
  stages.flatMap(({ name, nodes }) => [
    `Stage ${name}:`,
    ...nodes.flatMap(({ downs, node }) => [
      `  ${node}`,
      ...downs.flatMap((down) =>
        describeWork(
          down,
          down.unknown === undefined ? [] : [`outcome unknown: ${unknownText[down.unknown]}`],
        ),
      ),
    ]),
  ]);

/** Says where a step a rollback would leave in place is, and why. */
export function describeLeft({ node, stage, step, why }: LeftStep): string {
  const reasons: Readonly<Record<LeftStep['why'], string>> = {
    'new-machine': `${step} ran on the machine that ${node} was before`,
    'no-down': `${step} declares no down`,
    'node-undeclared': `${step} stays, because the Fleet configuration no longer declares ${node}`,
    'step-undeclared': `the procedure no longer declares ${step}`,
  };
  return `Stage ${stage}, ${node}: ${reasons[why]}.`;
}

const describeInPlace = ({ left, stages }: NonNullable<ProcedurePlan['inPlace']>): string[] => [
  ...(stages.length === 0
    ? []
    : [
        'In place from earlier runs, with the down a rollback would run:',
        ...describeDowns(stages).map((line) => `  ${line}`),
      ]),
  ...(left.length === 0
    ? []
    : [
        'In place from earlier runs, and left there by a rollback:',
        ...left.map((each) => `  ${describeLeft(each)}`),
      ]),
];

export const describeWarnings = (warnings: readonly string[]): string[] =>
  warnings.length === 0
    ? []
    : [`Warnings (${String(warnings.length)}):`, ...warnings.map((warning) => `  ${warning}`)];

/** The plan as lines for a person, the digest last. */
export function describeProcedurePlan(plan: ProcedurePlan): string[] {
  return [
    `${plan.procedure}: ${String(plan.stages.length)} stage(s), from ${plan.from}.`,
    ...describeInputs(plan.inputs),
    `On failure: ${plan.onFailure}`,
    ...plan.stages.flatMap(({ name, nodes }) => [
      `Stage ${name}:`,
      ...nodes.flatMap(({ listed = [], node, steps }) => [
        `  ${node}`,
        ...steps.flatMap(describeStep),
        ...listed.flatMap((each) => describeListed(each, networkText)),
      ]),
    ]),
    ...(plan.inPlace === undefined ? [] : describeInPlace(plan.inPlace)),
    ...describeWarnings(plan.warnings),
    `Digest: ${plan.digest}`,
  ];
}
