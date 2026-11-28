import type { Operation as HqOperation } from '../apply/ops.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { Operation } from '../formula/formula.js';
import type { Composed } from '../layers/compose.js';

export const actions = ['install', 'update', 'convert', 'remove', 'missing', 'unmanaged'] as const;

/**
 * One difference between desired and observed state.
 *
 * - `install`: declared, not on the host. Apply will add it.
 * - `update`: declared, on the host, different. Apply will change it.
 * - `convert`: on the host, but installed another way than declared. Apply will take it over.
 * - `remove`: on the host, owned by handspike, and no longer declared. Apply will remove it.
 * - `missing`: declared, not on the host, and apply cannot add it (no remote to clone, say).
 * - `unmanaged`: on the host, not declared. `handspike adopt` promotes, reverts, or ignores it.
 */
export type Change = {
  provider: string;
  action: (typeof actions)[number];
  item: string;
  detail: string;
  /** For owned files: what is there now (redacted) and what apply will write. */
  file?: { path: string; before: string | null; after: string };
  /**
   * What apply does for this change. Changes with none are reported but not applied yet. A
   * planner ported to formulas gives a formula's operation; the others give one of hq's old
   * operations, which planning bridges (`planRun`) until HSPK-55 ports them. Only hq's has a
   * `kind`, which tells them apart.
   */
  op?: HqOperation | PlannedOperation;
  /**
   * The ids of operations this change's `op` requires that its planner found already true, so no
   * operation for them is in the run. `planRun` drops requirements on them.
   */
  satisfied?: readonly string[];
  /**
   * For each id its `op` requires that another planner plans, that planner's provider id. A run
   * that leaves that planner out drops the requirement (`planRun`); one on an operation this
   * change's own planner plans needs no entry.
   */
  plannedBy?: Readonly<Record<string, string>>;
};

/** A formula's operation, as a change carries it: it has no `kind`, which hq's operations have. */
export type PlannedOperation = Operation & { kind?: undefined };

/** Observations by provider id. A provider with no entry was not captured. */
export type Observations = ReadonlyMap<string, CaptureOutcome>;

/** The captured data of one provider, or undefined when it was absent, skipped, failed, or not captured. */
// The caller names the shape it expects; the captured data is not validated here.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
export function observed<T>(observations: Observations, provider: string): T | undefined {
  const outcome = observations.get(provider);
  return outcome?.status === 'captured' ? (outcome.data as T) : undefined;
}

/**
 * Turns composed layers plus observations into the changes for one provider. Runs on the
 * controller. A change it makes names, in `plannedBy`, the planner of each thing it requires of
 * another planner.
 */
export type Planner = {
  provider: string;
  plan(composed: Composed, observations: Observations): Promise<Change[]>;
};
