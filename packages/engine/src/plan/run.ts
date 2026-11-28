import { mergeOperations, operationKey, operationOrder } from '../apply/ops.js';
import type { Operation as HqOperation } from '../apply/ops.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { combineOperations } from '../formula/run.js';
import { hqOperation } from '../formulas/bridge.js';
import type { Change } from './types.js';

/** Where each ported formula runs in hq's operation order: where the operation it replaces ran. */
const placeOf: Readonly<Record<string, HqOperation['kind']>> = {
  'brew.cask': 'brew-cask',
  'brew.formula': 'brew-install',
  'brew.tap': 'brew-tap',
  'files.file': 'write-file',
  'git.config': 'git-config',
  'handspike.binary': 'install-file',
  'harness.entry': 'harness-cli',
  'installer.tool': 'install-script',
  'mise.tool': 'mise-install',
  'settings.key': 'merge-settings',
  'workspace.clone': 'git-clone',
  'mise.trust': 'mise-trust',
  'mise.dir-tools': 'mise-install-dir',
  't3.project': 't3-project-add',
  'skills.cli-skill': 'skills-add',
  'skills.folder': 'install-skill',
  'skills.latest': 'skills-update',
};

/**
 * The run for the changes the selected planners made (ADR-0031). hq's old operations merge as
 * `mergeOperations` merged them and are each bridged as an `hq.operation`; a formula's operation
 * takes the place in hq's `operationOrder` of the operation it replaces. Within one place, the
 * operations keep the order of the changes.
 *
 * `combineOperations` then joins equal operations and drops two kinds of requirement: on what a
 * change reports already true (its `satisfied`), and on an id a change names, in its `plannedBy`,
 * a planner left out of `selected`, by provider id. None selected means every planner was, so
 * none is dropped for the second reason. Any other requirement no operation in the run meets
 * still fails. Two changes that name different planners for one id are a planning error, thrown.
 */
export function planRun(changes: readonly Change[], selected: readonly string[] = []): Operation[] {
  const placed: { place: number; position: number; op: Operation }[] = [];
  const hq: { position: number; op: HqOperation }[] = [];
  changes.forEach(({ op }, position) => {
    if (op === undefined) {
      return;
    }
    if (op.kind !== undefined) {
      hq.push({ position, op });
      return;
    }
    const kind = placeOf[op.formula];
    if (kind === undefined) {
      throw new Error(`${op.formula} has no place in the order of a run yet`);
    }
    placed.push({ place: operationOrder.indexOf(kind), position, op });
  });
  const firstAt = new Map<string, number>();
  for (const { position, op } of hq) {
    if (!firstAt.has(operationKey(op))) {
      firstAt.set(operationKey(op), position);
    }
  }
  for (const op of mergeOperations(hq.map((h) => h.op))) {
    placed.push({
      place: operationOrder.indexOf(op.kind),
      position: firstAt.get(operationKey(op)) ?? 0,
      op: operation(hqOperation, op),
    });
  }
  const ordered = placed.toSorted((a, b) => a.place - b.place || a.position - b.position);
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
