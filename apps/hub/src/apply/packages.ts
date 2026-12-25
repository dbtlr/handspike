import { scriptData } from '@handspike/engine/capture/sources/scripts.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import { scriptThing } from '@handspike/engine/formulas/scripts.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import { packageObservation } from '@handspike/engine/packages/schema.js';
import type { PackageObservation } from '@handspike/engine/packages/schema.js';
import { selectionDigest } from '@handspike/engine/packages/selection.js';
import { miseSetup, setupSteps } from '@handspike/engine/packages/setup.js';
import { miseReportHold } from '@handspike/engine/plan/packages.js';
import { observed } from '@handspike/engine/plan/types.js';
import type { Change, Observations } from '@handspike/engine/plan/types.js';

import { isRetirement } from '../database/runs.js';

/** The setup steps one manager's items wait for, in order, and what holds them all. */
type SetupGroup = { hold: string | undefined; steps: string[] };

const setupNames = ['packages.homebrew', 'packages.xcode', 'packages.mise'];

// Homebrew's setup steps and holds, on a Mac. Use the capture only to select defaults. The Hub
// still checks needsFacts against actual inspection results for every monitored step it must rerun.
function homebrewSetup(
  composed: Composed,
  reading: PackageObservation | undefined,
  facts: Inventory['facts'],
  monitored: ReadonlySet<string>,
) {
  const config = composed.packages!;
  const fresh = reading?.selection === selectionDigest(config);
  const status = facts.homebrew?.status;
  const existing =
    fresh &&
    reading?.installed &&
    (status === undefined || status === 'unknown') &&
    !config.setup.homebrew &&
    !config.setup.xcode;
  const selection = existing ? { ...facts, homebrew: { status: 'yes' as const } } : facts;
  const installed = selection.homebrew?.status;
  let hold;
  if (!fresh) {
    hold = 'a current package capture';
  } else if (installed !== 'no' && installed !== 'yes') {
    hold = 'a current Homebrew inspection';
  } else if (reading?.installed !== (installed === 'yes')) {
    hold = 'matching Homebrew inspection and package capture';
  }
  return { hold, steps: setupSteps(config, selection, monitored) };
}

// mise's setup step and hold, on every Node (docs/packages.md, "Prepare a package manager > mise").
// An Agent that reports no mise, as one from before mise, leaves mise unobserved, never missing.
function miseSetupFor(
  composed: Composed,
  reading: PackageObservation | undefined,
  skipped: boolean,
  inventory: Parameters<typeof miseSetup>[2],
  monitored: ReadonlySet<string>,
) {
  const config = composed.packages!;
  const mise = reading?.mise;
  if (skipped || (reading !== undefined && mise === undefined)) {
    const { steps } = miseSetup(config, undefined, inventory, monitored);
    return { hold: steps.length ? miseReportHold : undefined, steps };
  }
  const found = mise?.selection === selectionDigest(config, 'mise') ? mise.installed : undefined;
  const { hold, steps } = miseSetup(config, found, inventory, monitored);
  return { hold, steps };
}

// Setup goes through the ordinary script planner and authorization path. Inventory
// and package capture arrive independently. A successful live listing proves
// a package manager is present for routine work, but cannot authorize a setup step.
// `inventory` is the Agent's current inventory, undefined when it is missing or failed, and
// `home` the Node's home folder.
export function preparePackages(
  composed: Composed,
  observations: Observations,
  inventory: Inventory | undefined,
  home: string,
): { brew?: SetupGroup; mise?: SetupGroup } | undefined {
  const config = composed.packages;
  if (!config || !config.items.length) {
    return undefined;
  }
  const data = observed<unknown>(observations, 'packages');
  const reading = data === undefined ? undefined : packageObservation.parse(data);
  const scripts = observed<unknown>(observations, 'scripts');
  const monitored = new Set<string>();
  if (scripts !== undefined) {
    const { steps } = scriptData.parse(scripts);
    for (const name of setupNames) {
      if (steps.some((step) => step.thing === scriptThing(name))) {
        monitored.add(name);
      }
    }
  }
  const groups: { brew?: SetupGroup; mise?: SetupGroup } = {};
  const add = (manager: 'brew' | 'mise', group: ReturnType<typeof homebrewSetup>) => {
    for (const step of group.steps) {
      composed.scripts.set(step.name, step);
    }
    groups[manager] = {
      hold: group.hold,
      steps: group.steps.map((step) => scriptThing(step.name)),
    };
  };
  if (composed.host.os === 'darwin' && config.items.some((item) => item.manager === 'brew')) {
    add('brew', homebrewSetup(composed, reading, inventory?.facts ?? {}, monitored));
  }
  if (config.items.some((item) => item.manager === 'mise')) {
    const skipped = observations.get('packages')?.status === 'skipped';
    const software = inventory && { home, software: inventory.software };
    add('mise', miseSetupFor(composed, reading, skipped, software, monitored));
  }
  return groups;
}

const itemPrefix = (manager: 'brew' | 'mise' | 'apt') => `${packageFormula.name}:${manager}:`;

/**
 * The `apt.elevation` of each apt change among `operations` (docs/packages.md, "Authorize apt
 * changes"): every one runs apt-get through sudo, and the setting chooses only when the Hub needs
 * authorization for it. A retirement runs nothing, and neither does an operation in `changes` that
 * only updates the record of what the Node matches, so they have none.
 */
export function aptElevations(
  composed: Composed,
  operations: readonly { id: string; formula: string; inputs: unknown }[],
  changes: readonly Change[],
): Map<string, 'sudo' | 'user'> {
  const elevation = composed.packages?.aptElevation ?? 'sudo';
  const records = new Set(
    changes.flatMap(({ op, recordsOnly }) => (op && recordsOnly ? [op.id] : [])),
  );
  return new Map(
    operations
      .filter(
        (op) =>
          op.formula === packageFormula.name &&
          op.id.startsWith(itemPrefix('apt')) &&
          !records.has(op.id) &&
          !isRetirement(op),
      )
      .map((op) => [op.id, elevation] as const),
  );
}

/**
 * Holds each manager's items, and its setup steps, with that manager's hold, and orders them:
 * each setup step after the one before it, and the items after the last.
 */
export function connectSetup(changes: Change[], setup: ReturnType<typeof preparePackages>) {
  if (!setup) {
    return;
  }
  const active = new Set(changes.flatMap(({ op }) => (op && !isRetirement(op) ? [op.id] : [])));
  for (const manager of ['brew', 'mise'] as const) {
    const group = setup[manager];
    if (!group) {
      continue;
    }
    const setupIds = group.steps.filter((id) => active.has(id));
    for (const change of changes) {
      const { op } = change;
      if (!op || isRetirement(op)) {
        continue;
      }
      const index = setupIds.indexOf(op.id);
      if (
        index === -1 &&
        (op.formula !== packageFormula.name || !op.id.startsWith(itemPrefix(manager)))
      ) {
        continue;
      }
      if (group.hold) {
        change.hold = group.hold;
      }
      const dependency = setupIds.at(index === -1 ? -1 : index - 1);
      if (index !== 0 && dependency) {
        change.op = { ...op, requires: [...op.requires, dependency] };
      }
    }
  }
}
