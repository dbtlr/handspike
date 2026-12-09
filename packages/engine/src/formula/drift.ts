import type { Executor } from '../executor/executor.js';
import type { Formula } from './formula.js';

// Keeping the desired state an operation reached, and checking it again for drift (ADR-0032).
// `runOperations` decides what a completed operation keeps with `keep`; the Agent stores it, the
// latest for each thing, and `recheck` checks every thing it holds on a scheduled check-in.

/**
 * What a completed operation leaves for the Agent to keep, about the thing its id names.
 *
 * - `record`: keep this recorded form, replacing what was kept for the thing.
 * - `retire`: the operation removed the thing; forget what was kept for it.
 * - `refused`: the recorded form held what redaction would change, so nothing of it is kept. The
 *   thing is reported as unchecked, with the reason, until a later operation on it.
 * - `none`: the formula keeps nothing; what was kept for the thing stays as it was.
 */
export type Kept =
  | { kind: 'record'; formula: string; formulaVersion: number; recorded: unknown }
  | { kind: 'retire' }
  | { kind: 'refused'; formula: string; formulaVersion: number; reason: string }
  | { kind: 'none' };

/**
 * One thing the Agent keeps: the operation id that names it, the formula and version that reached
 * it, and its recorded form, or null for a marker, which records why the thing cannot be checked:
 * the recorded form was refused, or the Agent no longer holds the formula version (ADR-0040). When
 * the Agent finds it no longer holds the version, it replaces the recorded form with a marker, which
 * stays until a later operation on the thing replaces it: holding the version again does not bring
 * the recorded form back.
 */
export type KeptThing = {
  thing: string;
  formula: string;
  formulaVersion: number;
  recorded: unknown;
  /** Why a marker cannot be checked. Present exactly when `recorded` is null. */
  unchecked?: string;
};

/**
 * How one kept thing fared when checked again. `holds`, or one of the drift outcomes, with a line
 * of what was found or why it could not be checked, redacted (ADR-0028) and cut to fit a report.
 */
export type Rechecked = {
  thing: string;
  outcome: 'holds' | 'drifted' | 'unrecognized' | 'unchecked';
  detail: string;
};

/**
 * What a completed operation keeps: the formula's recorded form of its inputs and what its last
 * probe found (`Drift.record`), or the inputs themselves for a formula that states no drift. A
 * recorded form that the recorded schema rejects, or that capture's redaction would change, is
 * refused, never kept, and so are inputs kept as they are that the formula's own `redact` would
 * change.
 */
export function keep(_formula: Formula, _inputs: unknown, _found: unknown): Kept {
  throw new Error('not built yet');
}

/**
 * Checks every kept thing again through `executor`, one after another, sharing one memo between
 * probes, and resolves one result for each, in the order given. A marker, a formula or version the
 * Agent no longer holds, a recorded form the schema rejects, and a probe that throws are each
 * `unchecked`; a probe that finds an unknown shape is `unrecognized`; a check that fails is
 * `drifted`. Nothing is backed up or changed: a probe that asks for a backup is `unchecked`.
 */
export async function recheck(
  _formulas: ReadonlyMap<string, Formula>,
  _executor: Executor,
  _kept: readonly KeptThing[],
): Promise<Rechecked[]> {
  throw new Error('not built yet');
}
