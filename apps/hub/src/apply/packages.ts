import { scriptData } from '@handspike/engine/capture/sources/scripts.js';
import { scriptThing } from '@handspike/engine/formulas/scripts.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import { packageObservation } from '@handspike/engine/packages/schema.js';
import { selectionDigest } from '@handspike/engine/packages/selection.js';
import { setupSteps } from '@handspike/engine/packages/setup.js';
import { observed } from '@handspike/engine/plan/types.js';
import type { Change, Observations } from '@handspike/engine/plan/types.js';

import { isRetirement } from '../database/runs.js';

// Setup goes through the ordinary script planner and authorization path. Inventory
// and package capture arrive independently. A successful live listing proves
// Homebrew is present for routine work, but cannot authorize a setup step.
export function preparePackages(
  composed: Composed,
  observations: Observations,
  facts: Inventory['facts'],
) {
  const config = composed.packages;
  if (!config || composed.host.os !== 'darwin' || !config.items.length) {
    return undefined;
  }
  const data = observed<unknown>(observations, 'packages');
  const reading = data === undefined ? undefined : packageObservation.parse(data);
  const fresh = reading?.selection === selectionDigest(config);
  const status = facts.homebrew?.status;
  const existing =
    fresh &&
    reading?.installed &&
    (status === undefined || status === 'unknown') &&
    !config.setup.homebrew &&
    !config.setup.xcode;
  // Use the capture only to select defaults. The Hub still checks needsFacts
  // against actual inspection results for every monitored step it must rerun.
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
  const scripts = observed<unknown>(observations, 'scripts');
  const monitored = new Set<string>();
  if (scripts !== undefined) {
    const { steps } = scriptData.parse(scripts);
    for (const name of ['packages.homebrew', 'packages.xcode']) {
      if (steps.some((step) => step.thing === scriptThing(name))) {
        monitored.add(name);
      }
    }
  }
  const steps = setupSteps(config, selection, monitored);
  for (const step of steps) {
    composed.scripts.set(step.name, step);
  }
  return { hold, steps: steps.map((step) => scriptThing(step.name)) };
}

export function connectSetup(changes: Change[], setup: ReturnType<typeof preparePackages>) {
  if (!setup) {
    return;
  }
  const active = new Set(changes.flatMap(({ op }) => (op && !isRetirement(op) ? [op.id] : [])));
  const setupIds = setup.steps.filter((id) => active.has(id));
  for (const change of changes) {
    const { op } = change;
    if (!op || isRetirement(op)) {
      continue;
    }
    const index = setupIds.indexOf(op.id);
    if (index === -1 && op.formula !== 'packages.item') {
      continue;
    }
    if (setup.hold) {
      change.hold = setup.hold;
    }
    const dependency = setupIds.at(index === -1 ? -1 : index - 1);
    if (index !== 0 && dependency) {
      change.op = { ...op, requires: [...op.requires, dependency] };
    }
  }
}
