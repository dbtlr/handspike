import { homeRelative } from '../capture/home.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { Operation } from '../formula/formula.js';
import type { Composed } from '../layers/compose.js';

export const actions = [
  'install',
  'update',
  'convert',
  'move',
  'monitor',
  'remove',
  'missing',
  'unmanaged',
] as const;

/**
 * One difference between desired and observed state.
 *
 * - `install`: declared, not on the host. Apply will add it.
 * - `update`: declared, on the host, different. Apply will change it.
 * - `convert`: on the host, but installed another way than declared. Apply will take it over.
 * - `move`: on the host under another name, declared the same way under this one. Apply carries
 *   what handspike keeps for it over to this name, and changes nothing on the host.
 * - `monitor`: declared and already as declared, but the Agent keeps no check of it. Apply starts
 *   checking it for drift, and changes nothing on the host.
 * - `remove`: on the host, owned by handspike, and no longer declared. Apply will remove it.
 * - `missing`: declared, not on the host, and apply cannot add it (no remote to clone, say).
 * - `unmanaged`: on the host, not declared. `handspike adopt` promotes, reverts, or ignores it.
 */
export type Change = {
  provider: string;
  action: (typeof actions)[number];
  item: string;
  detail: string;
  /** The formula's operation that apply carries out for this change. Changes with none are reported but not applied yet. */
  op?: Operation;
  /** A prerequisite the current observations cannot satisfy. */
  hold?: string;
  /**
   * Set when a declared path is already as declared, present or absent, and `op` only starts or ends
   * its drift check. Nothing waits for such an operation, and no stage of a procedure holds or sends
   * it. A withdrawal, which also only ends a check, does not carry this, and a stage can hold it.
   */
  checkOnly?: true;
  /**
   * Set when the Node already matches what `op` declares of a package, present or absent, so apply
   * is expected only to update its record and to run no command that changes a package.
   */
  recordsOnly?: true;
  /** A settled script included only to supply fresh outputs or renew one-run evidence. */
  recheckOnly?: 'input' | 'proof';
  /**
   * The ids of operations this change's `op` requires that its planner found already true, so no
   * operation for them is in the run. `planRun` drops requirements on them.
   */
  satisfied?: readonly string[];
  /**
   * For each id its `op` requires that another planner plans, that planner's capture source id. A run
   * that leaves that planner out drops the requirement (`planRun`); one on an operation this
   * change's own planner plans needs no entry.
   */
  plannedBy?: Readonly<Record<string, string>>;
};

/** Observations by capture source id. A source with no entry was not captured. */
export type Observations = ReadonlyMap<string, CaptureOutcome>;

/** The captured data of one capture source, or undefined when it was absent, skipped, failed, or not captured. */
// The caller names the shape it expects; the captured data is not validated here.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
export function observed<T>(observations: Observations, provider: string): T | undefined {
  const outcome = observations.get(provider);
  return outcome?.status === 'captured' ? (outcome.data as T) : undefined;
}

/** Whether the Node's Agent holds a formula at a version. */
export type AgentHolds = (formula: { readonly name: string; readonly version: number }) => boolean;

/** Whether an operation waits for a stage of a procedure to release what it declares. */
export type WaitsForStage = (op: Operation) => boolean;

/**
 * Turns composed layers plus observations into the changes for one capture source. Runs on the
 * controller. A change it makes names, in `plannedBy`, the planner of each thing it requires of
 * another planner.
 */
export type Planner = {
  provider: string;
  /**
   * `home` is the home folder of the Node being planned for, which a planner uses to compare a
   * declaration with captured state in the captured `~/` form (`inCapturedForm`). It is
   * `undefined` when that Node's home is not known, as for a stored capture of another Node; the
   * declaration is then compared as written. Every caller passes it, so none skips the form by
   * leaving it out.
   *
   * `holds` says whether the Node's Agent holds a formula at a version. A planner that can plan
   * the same change two ways plans the newer way only for an Agent that holds its formula. Absent,
   * it plans for an Agent that holds only what every supported Agent holds.
   *
   * `waitsForStage` says whether an operation waits for a stage, for a planner whose operations can
   * change what another declares. Absent, nothing waits.
   */
  plan(
    composed: Composed,
    observations: Observations,
    home: string | undefined,
    finishingRun?: string,
    discovered?: ReadonlyMap<string, string>,
    holds?: AgentHolds,
    waitsForStage?: WaitsForStage,
  ): Promise<Change[]>;
};

/**
 * A declared value in the form captured state is kept in: the Node's home folder
 * followed by `/` written as `~/` in every string, map keys kept. Compare this, not the declaration
 * as written, with captured state. The operation still carries the declaration as written.
 */
export function inCapturedForm(value: string, home: string | undefined): string;
export function inCapturedForm(value: unknown, home: string | undefined): unknown;
export function inCapturedForm(value: unknown, home: string | undefined): unknown {
  return home === undefined ? value : homeRelative(value, home);
}
