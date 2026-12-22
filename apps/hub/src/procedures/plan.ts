import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { maxRunBytes, maxRunOperations, runOperationSchema } from '@handspike/api/run.js';
import type { NetworkChecks, RunOperation } from '@handspike/api/run.js';
import { redactText, redactValue } from '@handspike/engine/capture/redact.js';
import { loadProcedure, stageNodes, stageSteps } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { procedureStep, procedureThing } from '@handspike/engine/formulas/procedures.js';
import { permissionKey } from '@handspike/engine/inventory/permissions.js';
import { composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import type { Variables } from '@handspike/engine/layers/variables.js';
import { EX_DATAERR, escapeControlCharacters, FatalError } from '@loomcli/core';

import { networkChecksFor } from '../apply/plan.js';
import { readInventory } from '../database/inventory.js';
import type { RunChange } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { startProblems } from './readiness.js';
import { describeInputs } from './status.js';

// The plan of a procedure run: the stages it covers, the Nodes each selects and each step as its
// Node receives it. The digest binds only what the folder and the operator say, so nothing the Hub
// observes of a Node changes it.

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
};

/** What the folder says a run is: the stages it covers, from the one it starts at. */
export type ComposedProcedure = {
  readonly digest: string;
  readonly from: string;
  readonly stages: readonly { readonly name: string; readonly nodes: readonly NodeSteps[] }[];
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

/**
 * Reads the procedure from the folder and fills in the stages the run covers for each Node they
 * select. Checks the whole file, but selects Nodes and fills in steps only from the stage the run
 * starts at. Throws for whatever makes the procedure impossible to run as written.
 */
export async function composeProcedure(
  checkout: string,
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
  const stages = await Promise.all(
    covered.map(async (stage) => ({
      name: stage.name,
      nodes: await Promise.all(
        stageNodes(fleet, name, stage).map(async (host) => {
          // One reading fills in both, so the plan shows what its digest approves.
          const variables = await composeNodeVariables(checkout, host);
          return {
            node: nodeIdentitySchema.parse(host.name),
            shown: stageSteps(redactedByName(variables), host, name, stage, hidden),
            steps: stageSteps(variables, host, name, stage, inputs),
          };
        }),
      ),
    })),
  );
  const digest = sha256({
    from: first.name,
    inputs: Object.fromEntries(inputs),
    procedure: name,
    stages: stages.map((stage) => ({
      name: stage.name,
      nodes: stage.nodes.map(({ node, steps }) => ({ node, steps })),
    })),
  });
  return { digest, from: first.name, stages };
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
  const what = `step ${step.name} of stage ${step.stage} changes the network of ${node}, whose connection check needs`;
  const checks = networkChecksFor(database, node);
  if (checks === 'access') {
    return `${what} the operator's administrator identity file, and a procedure takes none. Make that change with handspike-hub node apply ${node} --identity-file FILE`;
  }
  if (checks === 'adoption' && sshRoutes(database).get(node)?.managedAccount === undefined) {
    return `${what} the managed account for its SSH login, which the Hub does not know. To record it, adopt it again with handspike-hub node adopt`;
  }
  return undefined;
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
  for (const { node, steps } of nodes) {
    const problem = networkProblem(database, node, steps);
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
  const stored = readInventory(database, node);
  const answers = stored?.failedAt === undefined ? stored?.inventory : undefined;
  return steps.flatMap((step) => {
    const elevated = step.elevation === 'sudo' || step.elevation === 'root';
    const listed = step.passwordlessSudo ?? [];
    // Rules for the commands a `sudo` step lists stand in for full passwordless sudo.
    const full =
      elevated && !(step.elevation === 'sudo' && listed.length > 0)
        ? [['full passwordless sudo', answers?.fullPasswordlessSudo] as const]
        : [];
    const commands = listed.map(
      (call, index) =>
        [
          `passwordless sudo for its command #${String(index + 1)}`,
          answers?.passwordlessSudo?.[permissionKey(call)],
        ] as const,
    );
    const missing = [...full, ...commands].filter(([, answer]) => answer !== 'allowed');
    return missing.length === 0
      ? []
      : [
          `${node}: step ${step.name} of stage ${step.stage} needs ${missing
            .map(([what, answer]) => `${what} (${answer ?? 'the Node has not answered yet'})`)
            .join(
              ' and ',
            )}. A procedure carries no password, so the step fails if sudo asks for one.`,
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

/** Refuses a run that some Node could not be sent as written. */
export function checkStages(database: Database, { stages }: ComposedProcedure): void {
  for (const stage of stages) {
    checkStage(database, stage);
  }
}

/** The plan to show of a procedure composed from the folder, or the refusal of one that cannot run. */
function viewProcedure(
  { database, version }: { readonly database: Database; readonly version: string },
  { inputs, procedure }: ProcedureRequest,
  composed: ComposedProcedure,
): ProcedurePlan {
  checkStages(database, composed);
  const each = composed.stages.flatMap(({ nodes }) => nodes);
  return {
    digest: composed.digest,
    from: composed.from,
    inputs: Object.fromEntries(redactedByName(inputs)),
    procedure,
    stages: composed.stages.map(({ name, nodes }) => ({
      name,
      nodes: nodes.map(({ node, shown }) => ({
        node,
        steps: shown.map((step) => showStep(database, node, step)),
      })),
    })),
    warnings: [
      ...startProblems(
        { database, version },
        each.map(({ node }) => node),
      ),
      ...each.flatMap(({ node, steps }) => sudoProblems(database, node, steps)),
    ],
  };
}

/** Plans a procedure from the checkout. Records nothing and sends nothing. */
export async function planProcedure(
  context: { readonly checkout: string; readonly database: Database; readonly version: string },
  request: ProcedureRequest,
): Promise<ProcedurePlan> {
  return viewProcedure(context, request, await composeProcedure(context.checkout, request));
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
      ...nodes.flatMap(({ node, steps }) => [`  ${node}`, ...steps.flatMap(describeStep)]),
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
