import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { maxRunBytes, maxRunOperations, runOperationSchema } from '@handspike/api/run.js';
import type { NetworkChecks, RunOperation } from '@handspike/api/run.js';
import { redactText, redactValue } from '@handspike/engine/capture/redact.js';
import {
  isRollout,
  loadProcedure,
  selects,
  stageNodes,
  stageSteps,
} from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import { operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { procedureStep, procedureThing } from '@handspike/engine/formulas/procedures.js';
import { composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import type { Variables } from '@handspike/engine/layers/variables.js';
import { EX_DATAERR, escapeControlCharacters, FatalError } from '@loomcli/core';

import { networkChecksFor, networkChecksProblem } from '../apply/plan.js';
import { releaseStore } from '../database/releases.js';
import type { RunChange } from '../database/runs.js';
import { listedThings, sameStage } from '../rollouts/gate.js';
import type { ListedThing } from '../rollouts/gate.js';
import { isPaired } from '../rollouts/missed.js';
import { describeListed, listedNetworkProblem, missingSudo, previewPart } from './listed.js';
import type { ShownListed } from './listed.js';
import { notReady, startProblems } from './readiness.js';
import { describeInputs } from './status.js';

// The plan of a procedure run: the stages it covers, the Nodes each selects and each step as its
// Node receives it. The digest binds only what the folder and the operator say, and what a rollout
// stage released last, so nothing the Hub observes of a Node changes it.

export type ProcedureRequest = {
  readonly procedure: string;
  /** The value of each input, by name. */
  readonly inputs: ReadonlyMap<string, string>;
  /** The stage to start from; the first when `undefined`. */
  readonly from: string | undefined;
};

/** The procedure cannot run as the operator asked for it. */
export class ProcedureRefusedError extends FatalError {
  static override readonly code = 'procedure-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'ProcedureRefusedError';
  }
}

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
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: readonly NodeSteps[];
    /** Set for a stage that rolls out declarations. */
    readonly rollout?: ListedStage;
    /** The Nodes a stage before it selects, one the run skips included. */
    readonly follows: ReadonlySet<string>;
  }[];
  /** Every rollout stage of the fleet, as this reading of the folder has them. */
  readonly rollouts: readonly ListedStage[];
};

const sha256 = (value: unknown): string =>
  new Bun.CryptoHasher('sha256').update(canonicalJson(value)).digest('hex');

/** Identifies one step as its Node receives it, to say later which one changed. */
export const stepDigest = (step: ProcedureStepInputs): string => sha256(step);

/** Values by name, a sensitive one redacted, to show. */
const redactedByName = (values: Variables): Map<string, string> =>
  new Map([...values].map(([name, value]) => [name, String(redactValue(String(value), name))]));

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
 * starts at. Throws for whatever makes the procedure impossible to run as written.
 */
export async function composeProcedure(
  { checkout, database }: Pick<PlanSettings, 'checkout' | 'database'>,
  request: ProcedureRequest,
): Promise<ComposedProcedure> {
  const { from, inputs, procedure: name } = request;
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
  const digest = sha256({
    from: first.name,
    inputs: Object.fromEntries(inputs),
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
  return { digest, from: first.name, rollouts, stages };
}

/**
 * Why a stage that changes the network cannot be sent to `node`, or `undefined` when it can: the
 * check that follows needs something the Hub does not have.
 */
export function networkProblem(
  database: Database,
  node: NodeIdentity,
  steps: readonly ProcedureStepInputs[],
): string | undefined {
  const step = steps.find((each) => each.changesNetwork === true);
  if (step === undefined) {
    return undefined;
  }
  const lacks = networkChecksProblem(database, node, networkChecksFor(database, node));
  return (
    lacks &&
    `step ${step.name} of stage ${step.stage} changes the network of ${node}, whose connection check needs ${lacks}`
  );
}

/**
 * The run a stage is on `node`: one operation for each step, each waiting for the one above it. A
 * step that changes the network is an attended barrier followed by the Node's connection checks.
 */
export function stageOperations(
  database: Database,
  node: NodeIdentity,
  steps: readonly ProcedureStepInputs[],
): RunOperation[] {
  return steps.map((step, index) => {
    const above = steps[index - 1];
    const network = step.changesNetwork === true;
    const parsed = runOperationSchema.safeParse({
      ...operation(procedureStep, step, above === undefined ? [] : [procedureThing(above)]),
      attended: network,
      barrier: network,
      ...(network && { network: networkChecksFor(database, node) }),
    });
    if (!parsed.success) {
      throw new ProcedureRefusedError(
        `step ${step.name} of stage ${step.stage} cannot be sent: ${parsed.error.issues.map(({ message }) => message).join('; ')}`,
      );
    }
    return parsed.data;
  });
}

/** What the activity audit log says of each step a stage's run carries out: never an input value. */
export const plannedChanges = (steps: readonly ProcedureStepInputs[]): RunChange[] =>
  steps.map((step) => ({
    action: 'run',
    detail: `stage ${step.stage} of procedure ${step.procedure}: ${describeOperation(builtInFormulas, operation(procedureStep, step))}`,
    item: step.name,
    operation: procedureThing(step),
    provider: 'procedures',
  }));

// Room for what a push carries beside its operations.
const pushMargin = 4096;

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
    if (steps.length > maxRunOperations) {
      throw new ProcedureRefusedError(
        `stage ${name} has ${String(steps.length)} steps, and one run carries at most ${String(maxRunOperations)}.`,
      );
    }
    const bytes = Buffer.byteLength(JSON.stringify(stageOperations(database, node, steps)));
    if (bytes > maxRunBytes - pushMargin) {
      throw new ProcedureRefusedError(
        `stage ${name} is ${String(bytes)} bytes for ${node}, and one run carries at most ${String(maxRunBytes - pushMargin)}.`,
      );
    }
  }
}

// What a step needs of the Node's sudo rules that the Hub does not know the Node to allow.
function sudoProblems(
  database: Database,
  node: NodeIdentity,
  steps: readonly ProcedureStepInputs[],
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
          `${node}: step ${step.name} of stage ${step.stage} needs ${missing}. A procedure carries no password, so the step fails if sudo asks for one.`,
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
};

/** A procedure's plan as `procedure plan` shows it: no sensitive input value is in it. */
export type ProcedurePlan = {
  readonly procedure: string;
  /** The stage the run starts from. */
  readonly from: string;
  readonly inputs: Readonly<Record<string, string>>;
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

function showStep(database: Database, node: NodeIdentity, step: ProcedureStepInputs): ShownStep {
  const { apply, changesNetwork, check, inputs, name } = step;
  return {
    action: check === undefined,
    apply: redactText(apply),
    ...(check !== undefined && { check: redactText(check) }),
    description: describeOperation(builtInFormulas, operation(procedureStep, step)),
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

type PlanSettings = {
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
export function mayMiss({ stages }: ComposedProcedure): ReadonlySet<NodeIdentity> {
  const last = stages.at(-1);
  const needed = new Set(
    stages.flatMap((stage) =>
      stage === last && stage.rollout !== undefined ? [] : stage.nodes.map(({ node }) => node),
    ),
  );
  return new Set(last?.nodes.flatMap(({ node }) => (needed.has(node) ? [] : [node])));
}

/** The plan to show of a procedure composed from the folder, or the refusal of one that cannot run. */
async function viewProcedure(
  { checkout, database, version }: PlanSettings,
  { inputs, procedure }: ProcedureRequest,
  composed: ComposedProcedure,
): Promise<ProcedurePlan> {
  checkStages(database, composed);
  const each = composed.stages.flatMap(({ nodes }) => nodes);
  const absent = mayMiss(composed);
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
    composed.stages.map(async ({ nodes, rollout }, index) => {
      const earlier = composed.stages.slice(0, index).flatMap((stage) => stage.rollout ?? []);
      return Promise.all(
        nodes.map(async ({ listed, node }) =>
          rollout === undefined ? undefined : previewPart(context, node, rollout, listed, earlier),
        ),
      );
    }),
  );
  return {
    digest: composed.digest,
    from: composed.from,
    inputs: Object.fromEntries(redactedByName(inputs)),
    procedure,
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
      ...startProblems(
        { database, version },
        each.map(({ node }) => node),
        absent,
      ),
      ...away,
      ...each.flatMap(({ node, steps }) => sudoProblems(database, node, steps)),
      ...previews.flat().flatMap((preview) => preview?.warnings ?? []),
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

function describeStep({ action, description, inputs, network }: ShownStep): string[] {
  return [
    `    ${description}${action ? ' [action: every run that reaches it repeats it]' : ''}`,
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

/** The plan as lines for a person, the digest last. */
export function describeProcedurePlan(plan: ProcedurePlan): string[] {
  return [
    `${plan.procedure}: ${String(plan.stages.length)} stage(s), from ${plan.from}.`,
    ...describeInputs(plan.inputs),
    ...plan.stages.flatMap(({ name, nodes }) => [
      `Stage ${name}:`,
      ...nodes.flatMap(({ listed = [], node, steps }) => [
        `  ${node}`,
        ...steps.flatMap(describeStep),
        ...listed.flatMap((each) => describeListed(each, networkText)),
      ]),
    ]),
    ...(plan.warnings.length === 0
      ? []
      : [
          `Warnings (${String(plan.warnings.length)}):`,
          ...plan.warnings.map((warning) => `  ${warning}`),
        ]),
    `Digest: ${plan.digest}`,
  ];
}
