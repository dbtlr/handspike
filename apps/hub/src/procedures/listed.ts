import type { Database } from 'bun:sqlite';

import { describePlanRefusal } from '@handspike/api/describe.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { NetworkChecks } from '@handspike/api/run.js';
import {
  redacted,
  redactText,
  redactValue,
  secretForms,
} from '@handspike/engine/capture/redact.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import { jobFormula } from '@handspike/engine/formulas/jobs.js';
import { permissionKey } from '@handspike/engine/inventory/permissions.js';
import type { SudoCommand } from '@handspike/engine/inventory/permissions.js';
import { isMap } from '@handspike/engine/layers/values.js';
import type { Variables } from '@handspike/engine/layers/variables.js';
import { declaresNetworkChange } from '@handspike/engine/plan/declarations.js';
import type { Declaration } from '@handspike/engine/plan/declarations.js';
import { escapeControlCharacters } from '@loomcli/core';

import { networkChecksProblem, planPart } from '../apply/plan.js';
import type { PlannedOperation } from '../apply/plan.js';
import { readInventory } from '../database/inventory.js';
import { networkChecksFor } from '../database/network-hold.js';
import type { StageRef } from '../database/releases.js';
import type { ListedThing } from '../rollouts/gate.js';

// What a procedure's plan shows of a rollout stage: each listed declaration as its Node composes it,
// and the change it makes as of the Node's latest report.

/** One change the stage would make for a listed declaration. */
export type ShownChange = {
  readonly description: string;
  /** The checks that follow a network change. */
  readonly network?: NetworkChecks;
  /**
   * The account of a scheduled job the change installs or replaces. Always `managed` for a removal,
   * whose account the plan does not know.
   */
  readonly job?: string;
};

/** What the approval of a change covers beside the change itself. */
type Marks = Pick<ShownChange, 'job' | 'network'>;

/**
 * A listed declaration. It has marks of its own when `changes` is absent, or is empty with `held` set,
 * so that no change carries them.
 */
export type ShownListed = Marks & {
  readonly name: string;
  /** The declaration as the Node composes it, redacted: null when the Node is not to have it. */
  readonly declared: unknown;
  /** The same in a few words. */
  readonly summary: string;
  /**
   * Absent when the Hub cannot plan for the Node. Empty when the Node matches, and when `held` says
   * why the Hub cannot plan the change.
   */
  readonly changes?: readonly ShownChange[];
  /**
   * Why at least one of the changes waits, or why the Hub has no change to plan, as of the Node's
   * latest report. The approval covers them all the same.
   */
  readonly held?: string;
};

/** Why the Hub cannot follow a network change that `node` lists for `stage` with its checks. */
export function listedNetworkProblem(
  database: Database,
  node: NodeIdentity,
  stage: string,
  listed: readonly ListedThing[],
): string | undefined {
  const changing = listed.find(
    ({ declaration }) => declaration !== undefined && declaresNetworkChange(declaration),
  );
  const lacks = changing && networkChecksProblem(database, node, networkChecksFor(database, node));
  return (
    lacks &&
    `${changing.name} of stage ${stage} changes the network of ${node}, whose connection check needs ${lacks}`
  );
}

const managedAccount = 'managed';

const hubTime = (): string => new Date().toISOString();

type Shown = Pick<ListedThing, 'declaration' | 'name' | 'thing'>;

// The declaration, whose text the digest binds, fixes a declared job's account and an explicit
// `changesNetwork`. The Hub's version fixes the built-in network packages, and the Hub's routes decide
// which checks follow a change, so the digest binds neither.
function marksOf(
  database: Database,
  node: NodeIdentity,
  { declaration, thing }: Pick<Shown, 'declaration' | 'thing'>,
): Marks {
  return {
    ...(thing.startsWith(`${jobFormula.name}:`) && {
      job: (declaration?.kind === 'job' ? declaration.value.account : undefined) ?? managedAccount,
    }),
    ...(declaration !== undefined &&
      declaresNetworkChange(declaration) && { network: networkChecksFor(database, node) }),
  };
}

function changeOf(
  { description, operation }: Pick<PlannedOperation, 'description' | 'operation'>,
  secrets: readonly string[],
): ShownChange {
  const job =
    operation.formula === jobFormula.name
      ? jobFormula.inputs.parse(operation.inputs).job
      : undefined;
  return {
    description: String(hide(description, secrets)),
    ...(operation.formula === jobFormula.name && { job: job?.account ?? managedAccount }),
    ...(operation.network !== undefined && { network: operation.network }),
  };
}

/** What `commands` and root work need of a Node's sudo rules that the Hub does not know it to allow. */
export function missingSudo(
  database: Database,
  node: NodeIdentity,
  { commands = [], full }: { readonly commands?: readonly SudoCommand[]; readonly full: boolean },
): string | undefined {
  const stored = readInventory(database, node);
  const answers = stored?.failedAt === undefined ? stored?.inventory : undefined;
  const needs = [
    ...(full ? [['full passwordless sudo', answers?.fullPasswordlessSudo] as const] : []),
    ...commands.map(
      (call, index) =>
        [
          `passwordless sudo for its command #${String(index + 1)}`,
          answers?.passwordlessSudo?.[permissionKey(call)],
        ] as const,
    ),
  ].filter(([, answer]) => answer !== 'allowed');
  return needs.length === 0
    ? undefined
    : needs
        .map(([what, answer]) => `${what} (${answer ?? 'the Node has not answered yet'})`)
        .join(' and ');
}

function sudoWarning(
  database: Database,
  node: NodeIdentity,
  stage: string,
  { declaration, name }: Shown,
  run: readonly Pick<PlannedOperation, 'needsSudo'>[],
): string[] {
  const missing = missingSudo(database, node, {
    ...(declaration?.kind === 'step' && declaration.value.passwordlessSudo !== undefined
      ? { commands: declaration.value.passwordlessSudo }
      : {}),
    full: run.some(({ needsSudo }) => needsSudo !== undefined),
  });
  return missing === undefined || run.length === 0
    ? []
    : [
        `${node}: ${name} of stage ${stage} needs ${missing}. A procedure carries no password, so it fails if sudo asks for one.`,
      ];
}

// The values of the Node's variables whose names say they are secret, in every form a text can hold
// them, the longest first so none is cut short. A declaration can hold one under a name that does not.
export function sensitiveValues(variables: Variables): string[] {
  return [...variables]
    .flatMap(([name, value]) =>
      redactValue(String(value), name) === String(value) ? [] : secretForms(String(value)),
    )
    .filter((form) => form !== '')
    .toSorted((a, b) => b.length - a.length);
}

/**
 * Redacts `value` for a person to read, with every one of `secrets` cut out of each text in it, and
 * each number that is one of them.
 */
export function hide(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'number') {
    return secrets.includes(String(value)) ? redacted(String(value)) : value;
  }
  if (typeof value === 'string') {
    return secrets.reduce((text, secret) => text.replaceAll(secret, redacted(secret)), value);
  }
  if (Array.isArray(value)) {
    return value.map((each) => hide(each, secrets));
  }
  return isMap(value)
    ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, hide(each, secrets)]))
    : value;
}

const isSensitive = (name: string | undefined): boolean => redactValue('0', name) !== '0';

// `redactValue` judges a text by the name of the field that holds it and leaves every number as it
// is, and a text or a number at any depth under a sensitive name is a secret. `under` is that name.
function redactUnder(value: unknown, under: string | undefined): unknown {
  if (typeof value === 'string') {
    return redactValue(value, under);
  }
  if (typeof value === 'number') {
    return under === undefined ? value : redacted(String(value));
  }
  if (Array.isArray(value)) {
    return value.map((each) => redactUnder(each, under));
  }
  return isMap(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, each]) => [
          key,
          redactUnder(each, under ?? (isSensitive(key) ? key : undefined)),
        ]),
      )
    : value;
}

// A setting's value is as sensitive as the last name of its key, which no field of its own says.
function redactSetting({ key, value }: Extract<Declaration, { kind: 'key' }>['value']): unknown {
  const name = key.at(-1);
  return redactUnder(value, isSensitive(name) ? name : undefined);
}

function summaryOf({ kind, value }: Declaration): string {
  switch (kind) {
    case 'step': {
      return Object.entries(value.inputs)
        .map(([key, input]) =>
          typeof input === 'string'
            ? `${key}=${String(redactValue(input, key))}`
            : `${key} from output ${input.output} of step ${input.step}`,
        )
        .join(', ');
    }
    case 'package': {
      return value.state === 'absent' ? 'absent' : `version ${value.version ?? 'any'}`;
    }
    case 'file': {
      if ('link' in value) {
        return `link to ${value.link}`;
      }
      return 'state' in value ? 'absent' : `content ${value.sha256?.slice(0, 12) ?? 'not text'}`;
    }
    case 'key': {
      return `${value.hold} ${JSON.stringify(redactSetting(value))}`;
    }
    case 'job': {
      return redactText([value.command, ...value.args].join(' '));
    }
    default: {
      return kind satisfies never;
    }
  }
}

// A setting's value is redacted once, by `redactSetting`: a second reading would take the
// fingerprint of the first one's marker, and the text and the JSON would then differ.
const redactDeclaration = ({ kind, value }: Declaration): unknown =>
  kind === 'key'
    ? Object.fromEntries(
        Object.entries(value).map(([field, each]) => [
          field,
          field === 'value' ? redactSetting(value) : redactValue(each, field),
        ]),
      )
    : redactValue(value);

function showDeclaration({ declaration, name }: Shown, secrets: readonly string[]) {
  return {
    declared: declaration === undefined ? null : hide(redactDeclaration(declaration), secrets),
    name,
    summary: String(
      hide(declaration === undefined ? 'not declared' : summaryOf(declaration), secrets),
    ),
  };
}

/** What the stage would do on `node`, as of the Node's latest report. */
export async function previewPart(
  context: {
    readonly checkout: string;
    readonly database: Database;
    /** Set when a stage before this one selects the Node, so this one checks each listed step again. */
    readonly recheckSteps: boolean;
    /** The lists already read. */
    readonly stages: readonly ListedStage[];
  },
  node: NodeIdentity,
  stage: ListedStage,
  listed: readonly ListedThing[],
  /** The stages of the same procedure that come first. */
  earlier: readonly StageRef[],
): Promise<{ readonly listed: readonly ShownListed[]; readonly warnings: readonly string[] }> {
  const { database } = context;
  const secrets = sensitiveValues(stage.nodes.get(node)?.composed.variables ?? new Map());
  const part = await planPart({ ...context, now: hubTime }, node, stage, earlier);
  if (part.kind === 'refused') {
    return {
      listed: listed.map((each) =>
        Object.assign(showDeclaration(each, secrets), marksOf(database, node, each)),
      ),
      warnings: [
        `${node}: the Hub cannot preview the changes of stage ${stage.stage}. ${describePlanRefusal(part.refusal, node)}`,
      ],
    };
  }
  const known = new Map(listed.map((each) => [each.thing, each.declaration]));
  const each = part.declarations.flatMap(({ held, name, operations, problem, thing }) => {
    const declaration = known.get(thing);
    const work = [
      ...part.run.filter(({ operation }) => operations.includes(operation.id)),
      ...held,
    ];
    const why = problem && String(hide(problem, secrets)).replace(/\.$/u, '');
    // A thing the Node lacks, as it should, says nothing.
    return declaration === undefined && work.length === 0 && why === undefined
      ? []
      : [{ shown: { declaration, name, thing }, why, work }];
  });
  const warningsOf = ({ shown, why, work }: (typeof each)[number]): string[] => {
    const sudo = sudoWarning(database, node, stage.stage, shown, work);
    return why === undefined
      ? sudo
      : [
          `${node}: ${shown.name} of stage ${stage.stage} is held: ${why}. The digest approves it all the same, so the stage sends it if nothing holds it by then and the Node still needs it. While it is held, the stage cannot succeed on ${node}.`,
          ...sudo,
        ];
  };
  return {
    listed: each.map(({ shown, why, work }) =>
      Object.assign(
        showDeclaration(shown, secrets),
        { changes: work.map((operation) => changeOf(operation, secrets)) },
        why !== undefined && { held: why },
        why !== undefined && work.length === 0 && marksOf(database, node, shown),
      ),
    ),
    warnings: each.flatMap(warningsOf),
  };
}

const markOf = ({ job }: Marks): string => {
  if (job === undefined) {
    return '';
  }
  return job === managedAccount ? ' [changes a scheduled job]' : ` [a recurring command as ${job}]`;
};

function describeChanges(shown: ShownListed): string {
  const { changes, held } = shown;
  if (changes === undefined) {
    return `not previewed${markOf(shown)}`;
  }
  if (changes.length === 0) {
    return held === undefined ? 'no change' : `not planned${markOf(shown)}`;
  }
  return changes.map((change) => `${change.description}${markOf(change)}`).join('; ');
}

/** One listed declaration as lines for a person. */
export function describeListed(
  shown: ShownListed,
  networkText: Readonly<Record<NetworkChecks, string>>,
): string[] {
  const { changes = [], held, name, summary } = shown;
  const network = [shown, ...changes].find((each) => each.network !== undefined)?.network;
  return [
    escapeControlCharacters(
      `    ${name}${summary === '' ? '' : ` (${summary})`}: ${describeChanges(shown)}`,
    ),
    ...(network === undefined
      ? []
      : [`      changes the network, then must pass ${networkText[network]}`]),
    ...(held === undefined ? [] : [escapeControlCharacters(`      held: ${held}`)]),
  ];
}
