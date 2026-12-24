import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { runOperationSchema } from '@handspike/api/run.js';
import {
  isRollout,
  loadProcedure,
  procedureNames,
  procedureSudo,
  selects,
  stageNodes,
  stageSteps,
} from '@handspike/engine/fleet/procedures.js';
import type { Procedure, StepStage } from '@handspike/engine/fleet/procedures.js';
import { InvalidFleetFileError, readHosts, rejectRoles } from '@handspike/engine/fleet/repo.js';
import { collectRollouts, otherEndings } from '@handspike/engine/fleet/rollouts.js';
import type { Host } from '@handspike/engine/fleet/schema.js';
import { compose, composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import { packageKey } from '@handspike/engine/packages/schema.js';
import { plan } from '@handspike/engine/plan/index.js';
import { undeliverableJob } from '@handspike/engine/plan/jobs.js';
import { packagePlaces } from '@handspike/engine/plan/packages.js';
import { planRun } from '@handspike/engine/plan/run.js';
import type { Change } from '@handspike/engine/plan/types.js';

import { preparePackages } from './apply/packages.js';
import { answerOf, describeOmissions } from './fleet-answer.js';
import { sizeProblem, stageOperations } from './procedures/operations.js';

// Checks a whole Fleet configuration folder for what the Hub would refuse, from the folder alone. It
// composes each Node and plans it as if the Node had reported nothing, with the Hub's own planners, so
// a rule of theirs needs no second form here.

/** One thing wrong with the folder, with every Node and procedure it affects. */
export type FleetProblem = {
  /**
   * The file, or several joined by `and`, with the place in it where one is known. Some problems of
   * what the scopes compose name only the document or the declaration. Null when the check does not
   * know the file.
   */
  readonly file: string | null;
  readonly problem: string;
  readonly nodes: readonly string[];
  readonly procedures: readonly string[];
};

export type FleetCheck = {
  /** Every Node with a file under `fleet/hosts`, one the check refuses included. */
  readonly nodes: readonly string[];
  readonly procedures: readonly string[];
  /**
   * What the Hub refuses: the first problem of each Node's configuration, and of each procedure. A
   * step stage gives the first of each Node it selects.
   */
  readonly refusals: readonly FleetProblem[];
  /** What the Hub accepts, and the Nodes named do not get as declared. A refused Node gives none. */
  readonly warnings: readonly FleetProblem[];
  /** What the check left out this time, then what it can never see. */
  readonly notChecked: readonly string[];
};

// Problems are joined by their text, so a text names no Node.
const anyNode = 'the Node';

const neverChecked = [
  'What depends on a Node itself: its installed packages, facts, sudo rights and existing files.',
  'The values an operator gives the inputs of a procedure, and the checks that follow a network change.',
  'The server recipe that node access reads.',
];

type Affected = { readonly node?: string; readonly procedure?: string };
type Found = Pick<FleetProblem, 'file' | 'problem'>;

// Gathers problems in the order found, each once with all it affects.
function collector() {
  const found = new Map<string, Found & { nodes: Set<string>; procedures: Set<string> }>();
  return {
    add({ file, problem }: Found, { node, procedure }: Affected = {}) {
      const key = JSON.stringify([file, problem]);
      const entry = found.get(key) ?? { file, nodes: new Set(), problem, procedures: new Set() };
      found.set(key, entry);
      if (node !== undefined) {
        entry.nodes.add(node);
      }
      if (procedure !== undefined) {
        entry.procedures.add(procedure);
      }
    },
    all: (): FleetProblem[] =>
      [...found.values()].map(({ file, nodes, problem, procedures }) => ({
        file,
        nodes: [...nodes].toSorted(),
        problem,
        procedures: [...procedures].toSorted(),
      })),
  };
}
type Collector = ReturnType<typeof collector>;

const problemOf = (error: unknown): Found =>
  error instanceof InvalidFleetFileError
    ? { file: error.file, problem: error.problem }
    : { file: null, problem: error instanceof Error ? error.message : String(error) };

/** Runs `work`, or keeps why it failed and gives `undefined`. */
async function attempt<T>(
  refusals: Collector,
  affected: Affected,
  work: () => T | Promise<T>,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    refusals.add(problemOf(error), affected);
    return undefined;
  }
}

const hostFile = (node: string) => `fleet/hosts/${node}.yaml`;

// With no report, every declaration that the Hub can carry out becomes an operation, except the
// removal of a file that nothing may have put there.
async function planFromNothing(composed: Composed) {
  // Package setup joins the steps, which must not reach another reader of the composition.
  const own = { ...composed, scripts: new Map(composed.scripts) };
  const home = '/home/user';
  preparePackages(own, new Map(), undefined, home);
  const changes = await plan(own, new Map(), undefined, home);
  const operations = planRun(changes).map((op) => {
    const parsed = runOperationSchema.safeParse({ ...op, attended: false, barrier: false });
    if (!parsed.success) {
      throw new Error(
        `${op.id} cannot be sent: ${parsed.error.issues.map(({ message }) => message).join('; ')}`,
      );
    }
    // The digest of a plan is taken from this text, so a value it cannot carry leaves no plan.
    canonicalJson(parsed.data, op.id);
    return parsed.data;
  });
  return { changes, operations };
}

async function warnOf(
  warnings: Collector,
  composed: Composed,
  { changes, operations }: Awaited<ReturnType<typeof planFromNothing>>,
) {
  const { host, jobs, packages, repo } = composed;
  const node = host.name;
  const warn = (file: string | null, problem: string) => warnings.add({ file, problem }, { node });
  for (const { detail, item } of changes.filter(({ op }: Change) => op === undefined)) {
    warn(null, `${item}: ${detail}`);
  }
  for (const [name, job] of jobs ?? []) {
    const problem = undeliverableJob(job);
    if (problem !== undefined) {
      warn(null, `job ${name} is always held: ${problem}`);
    }
  }
  const apt =
    packages?.items.filter(({ manager, state }) => manager === 'apt' && state !== 'absent') ?? [];
  if (host.os === 'darwin' && apt.length > 0) {
    warn(
      packagePlaces(composed, apt),
      `a Mac has no apt, so the Hub always holds ${apt.map(packageKey).join(', ')}`,
    );
  }
  const { reasons } = answerOf(composed, await procedureSudo(repo, host));
  for (const { omission, text } of describeOmissions(anyNode, reasons)) {
    warn(omission === 'checkInInterval' ? hostFile(node) : null, text);
  }
  const large = sizeProblem('a first apply', anyNode, operations);
  if (large !== undefined) {
    warn(null, large);
  }
}

/** The steps of `stage` on `host`, with its first problem kept, if it has one. */
async function checkStage(
  repo: string,
  refusals: Collector,
  { inputs, name: procedure }: Procedure,
  stage: StepStage,
  host: Host,
) {
  const node = host.name;
  return attempt(refusals, { node, procedure }, async () => {
    const variables = await composeNodeVariables(repo, host);
    // Any text is a valid input, so one value stands for all.
    const values = new Map(inputs.map((input) => [input, 'value']));
    const steps = stageSteps(variables, { ...host, name: anyNode }, procedure, stage, values);
    const large = sizeProblem(`stage ${stage.name}`, anyNode, stageOperations('agent', steps));
    if (large !== undefined) {
      throw new InvalidFleetFileError(`fleet/procedures/${procedure}.yaml`, [large]);
    }
    return steps;
  });
}

async function checkProcedure(
  repo: string,
  refusals: Collector,
  name: string,
  hosts: readonly Host[],
  allHosts: boolean,
) {
  const procedure = await attempt(refusals, { procedure: name }, () => loadProcedure(repo, name));
  for (const stage of procedure?.stages ?? []) {
    // While a Node's file is refused, a stage that seems to select no Node may select that one.
    if (isRollout(stage) || !(allHosts || hosts.some((host) => selects(stage, host)))) {
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the first problem of a procedure is given.
    const selected = await attempt(refusals, { procedure: name }, () =>
      stageNodes({ hosts: [...hosts], repo }, name, stage),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- the first problem of a procedure is given.
    const checked = await Promise.all(
      (selected ?? []).map(async (host) => checkStage(repo, refusals, procedure!, stage, host)),
    );
    if (selected === undefined || checked.includes(undefined)) {
      return;
    }
  }
}

/** Checks the Fleet configuration in the folder `repo`. Reads the folder only, and writes nothing. */
export async function checkFleet(repo: string): Promise<FleetCheck> {
  const refusals = collector();
  const warnings = collector();
  await attempt(refusals, {}, () => rejectRoles(repo));
  const { errors, hosts } = await readHosts(repo);
  for (const { error, name } of errors) {
    refusals.add(problemOf(error), { node: name });
  }
  const composed = new Map<string, Composed>();
  for (const host of hosts) {
    const node = host.name;
    if (!nodeIdentitySchema.safeParse(node).success) {
      const problem = 'the name of a Node has at most 63 characters';
      refusals.add({ file: hostFile(node), problem }, { node });
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the Nodes are given in order.
    await attempt(refusals, { node }, async () => {
      const each = await compose(repo, host);
      const planned = await planFromNothing(each);
      composed.set(node, each);
      await warnOf(warnings, each, planned);
    });
  }
  const procedures = (await attempt(refusals, {}, () => procedureNames(repo))) ?? [];
  for (const error of await otherEndings(repo)) {
    refusals.add(problemOf(error));
  }
  for (const name of procedures) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the procedures are given in order.
    await checkProcedure(repo, refusals, name, hosts, errors.length === 0);
  }
  // A rollout stage is read from what its Nodes and every other procedure declare.
  const readable = refusals.all().length === 0;
  if (readable) {
    const rollouts = await attempt(refusals, {}, () => collectRollouts(repo, composed));
    for (const { error, procedure } of rollouts?.errors ?? []) {
      refusals.add(problemOf(error), { procedure });
    }
  }
  return {
    nodes: [...hosts.map(({ name }) => name), ...errors.map(({ name }) => name)].toSorted(),
    notChecked: [
      ...(readable || procedures.length === 0
        ? []
        : ['The rollout stages of procedures, until nothing else is refused.']),
      ...(errors.length === 0 || procedures.length === 0
        ? []
        : ['The stages of procedures on a Node whose own file is refused.']),
      ...neverChecked,
    ],
    procedures,
    refusals: refusals.all(),
    warnings: warnings.all(),
  };
}

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

function describeProblem({ file, nodes, problem, procedures }: FleetProblem): string {
  const affected = [...nodes, ...procedures.map((name) => `procedure ${name}`)].join(', ');
  return `  ${file === null ? '' : `${file}: `}${problem}${affected === '' ? '' : ` (${affected})`}`;
}

const list = (title: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : [title, ...lines];

/** The check as lines for a person. */
export function describeFleetCheck(check: FleetCheck): string[] {
  const { nodes, notChecked, procedures, refusals, warnings } = check;
  return [
    nodes.length === 0
      ? 'The folder declares no Node.'
      : `Checked ${counted(nodes.length, 'Node')} (${nodes.join(', ')}) and ${counted(procedures.length, 'procedure')}.`,
    ...list(`The Hub refuses (${refusals.length}):`, refusals.map(describeProblem)),
    ...list(
      `The Hub accepts, but the Nodes named do not get as declared (${warnings.length}):`,
      warnings.map(describeProblem),
    ),
    ...list(
      'Not checked:',
      notChecked.map((each) => `  ${each}`),
    ),
  ];
}
