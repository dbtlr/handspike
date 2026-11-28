import type { Operation } from '../formula/formula.js';
import { combineOperations } from '../formula/run.js';
import type { Change } from './types.js';

/**
 * The order of a run, by formula: files first, so tools see their new configuration; then tools;
 * then skills, settings, and harness entries; then packages; then workspaces; then apps. Removing
 * a CLI skill clears every agent's folder of that name, so skills.cli-skill comes before
 * skills.folder.
 */
const runOrder: readonly string[] = [
  'files.file',
  'handspike.binary',
  'installer.tool',
  'mise.tool',
  'skills.cli-skill',
  'skills.latest',
  'skills.folder',
  'settings.key',
  'git.config',
  'harness.entry',
  'brew.tap',
  'brew.formula',
  'workspace.clone',
  'mise.trust',
  'mise.dir-tools',
  't3.project',
  'brew.cask',
];

/**
 * The run for the changes the selected planners made (ADR-0031): their operations in `runOrder`
 * by formula, and within one formula in the order of the changes. An operation whose formula is
 * not in `runOrder` is a planning error, thrown.
 *
 * `combineOperations` then joins equal operations and drops two kinds of requirement: on what a
 * change reports already true (its `satisfied`), and on an id a change names, in its `plannedBy`,
 * a planner left out of `selected`, by provider id. None selected means every planner was, so
 * none is dropped for the second reason. Any other requirement no operation in the run meets
 * still fails. Two changes that name different planners for one id are a planning error, thrown.
 */
export function planRun(changes: readonly Change[], selected: readonly string[] = []): Operation[] {
  const ordered = changes
    .flatMap(({ op }) => (op === undefined ? [] : [op]))
    .map((op, position) => {
      const place = runOrder.indexOf(op.formula);
      if (place === -1) {
        throw new Error(`${op.formula} has no place in the order of a run`);
      }
      return { place, position, op };
    })
    .toSorted((a, b) => a.place - b.place || a.position - b.position);
  const plannerOf = new Map<string, string>();
  for (const [id, planner] of changes.flatMap((c) => Object.entries(c.plannedBy ?? {}))) {
    const named = plannerOf.get(id);
    if (named !== undefined && named !== planner) {
      throw new Error(`${id} is planned by ${named} and by ${planner}`);
    }
    plannerOf.set(id, planner);
  }
  const unselected = [...plannerOf].filter(
    ([, planner]) => selected.length > 0 && !selected.includes(planner),
  );
  return combineOperations(
    ordered.map((p) => p.op),
    new Set(changes.flatMap((c) => c.satisfied ?? [])),
    new Set(unselected.map(([id]) => id)),
  );
}
