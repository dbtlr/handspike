import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { redactString } from '../capture/redact.js';
import type { Backup } from '../executor/backup.js';
import type { Executor } from '../executor/executor.js';
import type { KeptThing } from './drift.js';

/**
 * One typed change to a Node: the desired state of one thing, and the formula that reaches it.
 * The planner builds it with `operation`, so its id is always the formula's
 * name and the thing it names.
 */
export type Operation = {
  /** `<formula>:<subject>`, such as `files.file:~/.profile`. Unique in a run, and stable across runs. */
  id: string;
  /** The name of the formula that carries it out. */
  formula: string;
  /** The version of that formula the operation was built from; only that exact version carries it out. */
  formulaVersion: number;
  /**
   * The whole desired state of the thing, as JSON values in the shape the formula's `inputs`
   * schema reads: not only the part that differs, because it is also what the thing is later
   * checked against. Home paths are written `~/`, so one thing has one id on every Node.
   */
  inputs: unknown;
  /**
   * The ids of the operations in the same run that must complete first. A planner names every
   * operation the thing depends on. `combineOperations` drops each id no planner produced that
   * a change of the run reported already true, or whose named planner was not selected, and
   * throws on any other, so a misspelled prerequisite never opens its gate. `runOperations` fails
   * an operation that still requires an id the run does not hold.
   */
  requires: readonly string[];
  /**
   * An attended operation. When it fails, the run stops: every operation not yet
   * started is skipped. The planner marks it.
   */
  attended?: boolean | undefined;
  /**
   * A barrier: when it fails, the run stops as for an attended operation. The planner
   * marks it.
   */
  barrier?: boolean | undefined;
};

/**
 * The shape of an operation that arrives from elsewhere, such as an Agent's request, checked
 * before it runs. Its inputs are checked later, by its formula's own schema.
 */
export const operationSchema = z.object({
  id: z.string(),
  formula: z.string(),
  formulaVersion: z.number().int(),
  inputs: z.unknown(),
  requires: z.array(z.string()),
  attended: z.boolean().optional(),
  barrier: z.boolean().optional(),
});

/**
 * The planner uses this classification to hold non-user work during catch-up.
 * A user formula can still need sudo for a particular operation. The declaration
 * and the Node’s reported needs determine whether the operator must authorize it.
 * Only the Hub changes SSH access.
 */
export type Privilege = 'user' | 'sudo' | 'ssh-access';

/**
 * What the probe found. A formula never guesses: when the machine is in a shape it does
 * not recognize, it says so, with everything it found, and the operation fails without applying.
 */
export type Probed<Found> =
  | {
      known: true;
      found: Found;
      /** What `runOperations` reports, in place of `already holds`, when the check holds. */
      detail?: string;
    }
  | { known: false; reason: string; findings: unknown };

/**
 * How `apply` went: a program that fails fails the operation, and nothing more of it runs. For
 * `applyMany`, verification decides each item except those explicitly refused.
 * `detail` says what ran and what it printed.
 */
export type Applied = ({ ok: true; detail: string } | { ok: false; detail: string }) & {
  /**
   * For `applyMany`: what happened to each item, aligned by index with the items it was given.
   * `runOperations` gives an item `details[i]` when present and the shared `detail` otherwise.
   */
  details?: readonly string[];
  /** Refused guarded writes by input position, each with its own conflict and recovery detail. */
  refused?: ReadonlyMap<number, string>;
  /** Evidence of successful writes, by item, for that item's verification probe alone. */
  written?: ReadonlyMap<number, unknown>;
};

/** What a formula is handed while it probes and applies. */
export type FormulaContext = {
  /** Named results live only for this run or drift pass, across applies that invalidate probe memos. */
  outputs: Map<string, ReadonlyMap<string, string>>;
  /** Agent-local records from before the run. Operation inputs cannot confer ownership. */
  previous?: ReadonlyMap<string, KeptThing> | undefined;
  written?: unknown;
  executor: Executor;
  /**
   * Copies a file or folder that apply is about to replace or delete into this run's backup folder,
   * named by its path on disk: under `home/` in the backup folder for a path that is the home on
   * disk or lies in it, and under `root/` for any other. `path` is absolute or `~/`, and one that
   * fails the executor's path rule, such as one with a `..` part, rejects and records nothing.
   * The backup holds what was there before the run: a
   * path backed up once is never saved again in the run, a path that was absent the first time
   * stays recorded as absent, and backing up a folder never overwrites a file inside it that was
   * saved earlier. A backup that would put one kind of thing where another was saved, such as a
   * link where a folder is, rejects. Resolves where it went, as `~/` when it is in the home, or
   * null when nothing was at the path before the run. It is the same backup apply makes.
   */
  backup(path: string): Promise<string | null>;
  /** Guard the entry through backup and change, sharing this run's record with `backup`. */
  changeWithBackup: Backup['changeWithBackup'];
  /**
   * Shares one expensive read, such as one program's listing, between probes. `runOperations` forgets
   * every memo after every apply, including one that fails or throws, so a verify or a later probe
   * never reads what was there before. A key starts with the lane's name, such as `files:listing`, so
   * the formulas of one lane share it and no other lane's collide with it, and names the
   * folder a read ran in when it depends on one.
   */
  memo<T>(key: string, read: () => Promise<T>): Promise<T>;
  /**
   * Does work a run does once, such as refreshing a package index before its first install, and
   * hands every later caller in the run the same outcome, a failure too. Unlike a memo, it is never
   * forgotten after an apply. A key starts with the lane's name, as a memo's does.
   */
  once<T>(key: string, work: () => Promise<T>): Promise<T>;
};

/**
 * Everything handspike knows about reaching one kind of desired state. `runOperations`
 * carries an operation out in five parts:
 *
 * 1. Inputs: parse the operation's inputs with `inputs`. Inputs that do not parse fail it.
 * 2. Probe: `probe` reads the current state and the facts the formula depends on. It reads live
 *    values, unredacted, since redaction happens only when results leave `runOperations`.
 *    `check` is handed the executor's home, so it compares the inputs and the live values with
 *    both in the captured `~/` form (`homeRelative`).
 * 3. Check: `check` compares what was found with the inputs. When it holds, the operation completes
 *    with nothing changed.
 * 4. Apply: `apply` runs fixed programs, chosen from what was found, through the executor.
 * 5. Verify: `runOperations` probes again and checks again. A check that still fails fails the
 *    operation.
 *
 * A lane supplies the formulas its planner's operations name, and states the configuration it
 * reads.
 */
export type Formula<Inputs = unknown, Found = unknown> = {
  /** Unique among the formulas an Agent holds: `<lane>.<thing>`, such as `files.file`. */
  name: string;
  /** Raised whenever what the formula does changes, so the Hub sends it only to Agents that hold it. */
  version: number;
  privilege: Privilege;
  /** An adapter declares a known change to connectivity from the operation it performs. */
  changesNetwork?(inputs: Inputs): boolean;
  /**
   * The schema of the desired state the operation carries. Its input and output are the same
   * type, and parsing inputs it has already parsed gives them back unchanged, so the inputs a
   * planner builds are the inputs `runOperations` reads. `operation` checks this.
   */
  inputs: z.ZodType<Inputs, Inputs>;
  /** The thing these inputs name, unique for this formula: a package name, a file path, a key. */
  subject(inputs: Inputs): string;
  /**
   * One line for the operator, such as `write ~/.profile`. `runOperations` hands it the inputs
   * already redacted as structure, so a secret in them never reaches the line.
   */
  describe(inputs: Inputs): string;
  /**
   * The inputs with every secret value in them replaced, for a formula whose inputs name a secret
   * as data rather than as a key, such as a git key `github.token` with its value. Absent,
   * `runOperations` redacts the inputs by key name and value shape.
   */
  redact?(inputs: Inputs): Inputs;
  probe(ctx: FormulaContext, inputs: Inputs): Promise<Probed<Found>>;
  /**
   * True when the desired state already holds. Pure: it reads only what the probe found, and the
   * executor's home, with which it puts the declared and the live value in the captured `~/` form
   * before comparing them (`homeRelative`).
   */
  check(inputs: Inputs, found: Found, home: string): boolean;
  apply(ctx: FormulaContext, inputs: Inputs, found: Found): Promise<Applied>;
  /**
   * Applies several of this formula's operations together, in as few program calls as their
   * changes allow, such as one install of `a` and `b` and one upgrade of `c`. Each item probed and
   * failed its check on its own. A formula reports a refused guarded write by the positions
   * of the affected items in this call, with their conflict and recovery detail. Those items
   * fail without verification. For all others, verification decides each status independently,
   * even when `applyMany` reports a general failure or throws. The detail is shared by every
   * item unless `details` gives an item its own.
   * Absent applies them one at a time.
   */
  applyMany?(
    ctx: FormulaContext,
    items: readonly { inputs: Inputs; found: Found }[],
  ): Promise<Applied>;
  /**
   * How the desired state an operation reached is kept and checked again for drift.
   * Absent, the formula keeps its inputs as they are and re-checks them with its own probe and
   * check, and refuses to keep them when its own `redact` would change them. `'none'` keeps
   * nothing, for a formula whose operations reach no state of their own, such as one that only
   * moves things other operations keep to their latest release; its operation leaves what was
   * kept for its thing as it was. A formula that installs something that follows its latest
   * release keeps a recorded form of what was installed, never `'none'`.
   */
  drift?: Drift<Inputs, Found, any> | 'none';
  /**
   * For a formula that carries what another formula keeps over to a new thing, such as a script
   * step's check to the step's new name: the thing kept now, the thing to keep it as, and the
   * other formula's operation inputs, whose recorded form replaces what was kept. A completed
   * operation of such a formula keeps a `move` (`keep`), and nothing of its own.
   */
  moves?(inputs: Inputs): {
    readonly from: string;
    readonly to: string;
    readonly formula: Formula;
    readonly inputs: unknown;
  };
};

/**
 * A formula's recorded form of the desired state it reached, and how to check it again.
 * The Agent keeps the recorded form, the latest for each thing, and on each scheduled check-in
 * probes for it and checks it.
 *
 * The recorded form holds every secret value, and every value redaction would change, only as
 * its fingerprint, and holds no large content, such as a whole file, only its hash. A
 * recorded form that redaction, or the formula's own `redact` where it keeps its inputs
 * as they are, would still change is not kept. It holds what was reached, never
 * what the Node follows: for a thing that tracks its latest release, it names the release that was
 * installed, so a newer release is not drift.
 *
 * `probe` and `holds` read only the Node: they ask no upstream source, such as a registry or a
 * remote, and change nothing, not even by installing a missing tool to run. `holds` is pure, as
 * `check` is.
 */
export type Drift<Inputs, Found, Recorded> = {
  /** The schema of the recorded form. It rejects a key it does not know, as `inputs` does. */
  recorded: z.ZodType<Recorded, Recorded>;
  /** Other things whose checks must supply results for this probe in the same pass. */
  requires?(recorded: Recorded): readonly string[];
  /**
   * The recorded form of what a completed operation reached, from its inputs and what its last
   * probe found, or null when the operation removed the thing, which retires the thing's record.
   * `home` is the executor's home folder: a value is put in the captured `~/` form
   * (`homeRelative`) before it is fingerprinted, as the probe puts the live value, so a
   * `~/` path and the same path written in full keep one fingerprint.
   */
  record(inputs: Inputs, found: Found, home: string): Recorded | null;
  /**
   * Reads the current state of the thing a recorded form names. What it found holds every secret
   * value as its fingerprint, in the recorded form's terms, so `holds` compares fingerprints and
   * what was found can be shown in a drift detail without a secret: redaction by key
   * misses a secret held as data, such as the value of a git key `github.token`.
   */
  probe(ctx: FormulaContext, recorded: Recorded): Promise<Probed<Found>>;
  /** True when the recorded form still holds. */
  holds(recorded: Recorded, found: Found, home: string): boolean;
};

/**
 * Builds an operation for a formula. It parses the inputs first, so the operation carries them as
 * `runOperations` will read them and its id comes from their canonical form. Throws, because the
 * planner that built them is wrong, on inputs the schema rejects, on a schema whose second parse
 * changes them, and on a subject that redaction would change, since an id is recorded
 * unredacted.
 */
export function operation<Inputs, Found>(
  formula: Formula<Inputs, Found>,
  inputs: Inputs,
  requires: readonly string[] = [],
): Operation {
  const parsed = formula.inputs.parse(inputs);
  if (!isDeepStrictEqual(formula.inputs.parse(parsed), parsed)) {
    throw new Error(`${formula.name}: its inputs change when parsed again`);
  }
  const subject = formula.subject(parsed);
  if (redactString(subject) !== subject) {
    throw new Error(`${formula.name}: the subject of an operation carries a secret`);
  }
  return {
    id: `${formula.name}:${subject}`,
    formula: formula.name,
    formulaVersion: formula.version,
    inputs: parsed,
    requires,
  };
}

/**
 * Where one operation ended. `completed`: the desired state holds, whether anything was
 * changed or it was found already true. `failed`: it could not be reached, or the run could not
 * carry it out as planned. `skipped`: it was not tried, because an operation it requires did not
 * complete.
 */
export type OperationResult = {
  reason?: 'needs-sudo';
  /** A failed operation that a program can still be carrying out, so nothing may run over it. */
  outcomeUnknown?: true;
  id: string;
  /** The formula's one-line description of it. Redacted. */
  operation: string;
  status: 'completed' | 'failed' | 'skipped';
  /** What ran and what the probe found, or why it failed or was skipped. Redacted. */
  detail: string;
};
