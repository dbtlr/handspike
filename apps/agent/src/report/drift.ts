import { maxDriftDetailLength, maxDriftThings } from '@handspike/api/drift.js';
import type { DriftedThing, DriftSnapshot } from '@handspike/api/drift.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import type { recheck } from '@handspike/engine/formula/drift.js';
import type { Formula } from '@handspike/engine/formula/formula.js';

import type { KeptRow, KeptStore } from '../state/kept.js';

// The drift pass of a scheduled check-in (ADR-0032, ADR-0043): it checks again every thing the
// Agent keeps, records how each fared, and gives the snapshot the check-in's report carries. The
// check-in loop (`./check-in.ts`) decides when it runs and bounds it in time.

export type DriftPassOptions = {
  readonly store: Pick<KeptStore, 'all' | 'setOutcome' | 'toMarker'>;
  /** The formulas the Agent holds: the ones its runs carry operations out with. */
  readonly formulas: ReadonlyMap<string, Formula>;
  /** The executor runs act through, which the re-check reads the Node with. */
  readonly executor: Executor;
  /** Checks every kept thing again, as `recheck` of the engine does. */
  readonly recheck: typeof recheck;
  readonly clock: () => Date;
};

// The marker reason for a thing whose formula version the Agent no longer holds.
const versionLost = (row: KeptRow): string =>
  `${row.formula} version ${row.formulaVersion} is no longer held`;

// Code-unit order, as `thing`s are compared everywhere the snapshot is read.
function byThing(a: { thing: string }, b: { thing: string }): number {
  if (a.thing === b.thing) {
    return 0;
  }
  return a.thing < b.thing ? -1 : 1;
}

// Things the Hub plans again (ADR-0040) come first, so the cut never leaves one out while it names
// other drift; within each kind, by thing.
const lostFirst = (a: DriftedThing, b: DriftedThing): number =>
  Number(b.reason === 'formula-version-lost') - Number(a.reason === 'formula-version-lost') ||
  byThing(a, b);

/**
 * Checks again every thing the store keeps, through `executor`, and gives the snapshot:
 *
 * 1. Each thing whose formula, at the version that reached it, the Agent no longer holds has its
 *    recorded form replaced by a marker, which stays until a later operation on the thing replaces
 *    it: holding the version again does not bring the recorded form back.
 * 2. Every thing, markers included, is checked again with `recheck`.
 * 3. Unless `signal` aborted meanwhile, in which case it throws and records nothing, each thing's
 *    outcome is recorded: one that holds clears it, and one that does not keeps the time it was
 *    first seen while its outcome stays the same, and takes the pass's time when it changes.
 * 4. The snapshot names the things that do not hold, ordered by thing, each detail cut to
 *    `maxDriftDetailLength`, at most `maxDriftThings` of them, with the rest counted in `omitted`.
 *    `checkedAt` is the pass's time.
 */
export async function driftPass(
  { clock, executor, formulas, recheck, store }: DriftPassOptions,
  signal: AbortSignal,
): Promise<DriftSnapshot> {
  for (const row of store.all()) {
    if (row.recorded !== null && formulas.get(row.formula)?.version !== row.formulaVersion) {
      store.toMarker(row.thing, row.keptAt, versionLost(row));
    }
  }
  const rows = store.all();
  const results = await recheck(
    formulas,
    executor,
    rows.map(({ formula, formulaVersion, recorded, thing, unchecked }) => ({
      formula,
      formulaVersion,
      recorded,
      thing,
      ...(unchecked === undefined ? {} : { unchecked }),
    })),
    { detailLength: maxDriftDetailLength },
  );
  signal.throwIfAborted();
  if (results.length !== rows.length) {
    throw new Error(`The re-check gave ${results.length} results for ${rows.length} things kept.`);
  }
  const checkedAt = clock().toISOString();
  const drifted: DriftedThing[] = [];
  for (const [index, row] of rows.entries()) {
    const result = results[index]!;
    if (result.thing !== row.thing) {
      throw new Error(`The re-check gave a result for ${result.thing} in place of ${row.thing}.`);
    }
    if (result.outcome === 'holds') {
      store.setOutcome(row.thing, row.keptAt, undefined);
      continue;
    }
    // `recheck` cuts each detail to fit, with a note of how much it cut.
    const { detail } = result;
    const since = row.drift?.outcome === result.outcome ? row.drift.since : checkedAt;
    store.setOutcome(row.thing, row.keptAt, { detail, outcome: result.outcome, since });
    drifted.push({
      detail,
      formula: row.formula,
      formulaVersion: row.formulaVersion,
      outcome: result.outcome,
      // A marker the pass made for a version it does not hold is told apart for the Hub to plan again.
      ...(row.unchecked === versionLost(row) ? { reason: 'formula-version-lost' as const } : {}),
      since,
      thing: row.thing,
    });
  }
  drifted.sort(lostFirst);
  return {
    checkedAt,
    omitted: Math.max(0, drifted.length - maxDriftThings),
    things: drifted.slice(0, maxDriftThings),
  };
}
