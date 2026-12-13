import { maxDriftDetailLength, maxDriftThings } from '@handspike/api/drift.js';
import type { DriftedThing, DriftSnapshot, RetiredThing } from '@handspike/api/drift.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { discoveryExecutor } from '@handspike/engine/executor/sudo.js';
import type { recheck } from '@handspike/engine/formula/drift.js';
import type { Formula } from '@handspike/engine/formula/formula.js';

import type { KeptRow, KeptStore } from '../state/kept.js';

// The drift pass of a scheduled check-in (ADR-0032, ADR-0043): it checks again every thing the
// Agent keeps, records how each fared, and gives the snapshot the check-in's report carries. The
// check-in loop (`./check-in.ts`) decides when it runs and bounds it in time.

export type DriftPassOptions = {
  readonly store: Pick<KeptStore, 'all' | 'markFormulaRetired' | 'setOutcome' | 'toMarker'>;
  /** The formulas the Agent holds: the ones its runs carry operations out with. */
  readonly formulas: ReadonlyMap<string, Formula>;
  /**
   * The formulas handspike retired on purpose, by name (`retiredFormulas` of the engine). Only these
   * end the checking of a thing: one held at no version and not named here is unknown, not retired.
   */
  readonly retired: ReadonlyMap<string, string>;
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
 * 1. A thing whose formula handspike retired (`retired`), and which the Agent holds at no version,
 *    is not checked again: it keeps what was kept, and is named apart from drift as lost coverage
 *    (ADR-0032), from when the Agent first found it, until a later operation on it replaces it.
 * 2. Each other thing whose formula, at the version that reached it, the Agent no longer holds has
 *    its recorded form replaced by a marker, which stays until a later operation on the thing
 *    replaces it: holding the version again does not bring the recorded form back.
 * 3. Every thing not retired, markers included, is checked again with `recheck`.
 * 4. Unless `signal` aborted meanwhile, in which case it throws and records nothing, each newly
 *    retired thing is marked, and each checked thing's outcome is recorded: one that holds clears
 *    it, and one that does not keeps the time it was first seen while its outcome stays the same,
 *    and takes the pass's time when it changes.
 * 5. The snapshot names the things that do not hold, lost versions first and then by thing, each
 *    detail cut to `maxDriftDetailLength`, at most `maxDriftThings` of them, with the rest counted
 *    in `omitted`; and, in `retired`, the retired things by thing, bounded the same way on their
 *    own, so they never crowd out drift. `checkedAt` is the pass's time.
 */
export async function driftPass(
  { clock, executor, formulas, recheck, retired, store }: DriftPassOptions,
  signal: AbortSignal,
): Promise<DriftSnapshot> {
  const isRetired = (row: KeptRow): boolean =>
    row.formulaRetiredAt !== undefined || (retired.has(row.formula) && !formulas.has(row.formula));
  for (const row of store.all()) {
    if (
      !isRetired(row) &&
      row.recorded !== null &&
      formulas.get(row.formula)?.version !== row.formulaVersion
    ) {
      store.toMarker(row.thing, row.keptAt, versionLost(row));
    }
  }
  const all = store.all();
  const rows = all.filter((row) => !isRetired(row));
  const results = await recheck(
    formulas,
    discoveryExecutor(executor),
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
  const retiredThings: RetiredThing[] = [];
  for (const row of all.filter(isRetired)) {
    if (row.formulaRetiredAt === undefined) {
      store.markFormulaRetired(row.thing, row.keptAt, checkedAt);
    }
    retiredThings.push({
      formula: row.formula,
      formulaVersion: row.formulaVersion,
      since: row.formulaRetiredAt ?? checkedAt,
      thing: row.thing,
    });
  }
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
  retiredThings.sort(byThing);
  return {
    checkedAt,
    omitted: Math.max(0, drifted.length - maxDriftThings),
    retired: {
      omitted: Math.max(0, retiredThings.length - maxDriftThings),
      things: retiredThings.slice(0, maxDriftThings),
    },
    things: drifted.slice(0, maxDriftThings),
  };
}
