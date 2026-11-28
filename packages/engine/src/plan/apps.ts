import type { z } from 'zod';

import { operation } from '../formula/formula.js';
import { brewCask } from '../formulas/brew.js';
import { caskInstalled, caskRefused, tapRequirement } from './brew.js';
import type { BrewObservation } from './brew.js';
import { appsSchema, document, packagesSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

export type App = {
  name: string;
  bundleId: string | null;
  source: string;
};

export type DeclaredApps = z.output<typeof appsSchema>;

/** How the layers declare an installed app: `cask ghostty`, `App Store`, `external (team)`, … Null when they do not. */
export function appDeclaration(declared: DeclaredApps, app: App): string | null {
  const cask = declared.casks.find((c) => c.name === app.name);
  if (cask !== undefined) {
    return `cask ${cask.cask}`;
  }
  if (declared.appStore.some((a) => a.bundleId === app.bundleId || a.name === app.name)) {
    return 'App Store';
  }
  if (declared.manual.includes(app.name)) {
    return 'manual';
  }
  if (declared.system.includes(app.name)) {
    return 'system';
  }
  const external = declared.external.find((e) => e.name === app.name);
  return external === undefined ? null : `external (${external.managedBy})`;
}

export const appsPlanner: Planner = {
  provider: 'apps',
  async plan(composed, observations) {
    if (composed.host.os !== 'darwin') {
      return [];
    }
    const declared = document(composed.data, 'apps', appsSchema);
    const apps = observed<{ apps: App[] }>(observations, 'apps')?.apps ?? [];
    const brew = observed<BrewObservation>(observations, 'packages.brew');
    const { taps } = document(composed.data, 'packages', packagesSchema).brew;
    const byName = new Map(apps.map((a) => [a.name, a]));
    const changes: Change[] = [];

    for (const { name, cask } of declared.casks) {
      if (caskInstalled(cask, brew)) {
        continue;
      }
      const refused = caskRefused(cask, brew);
      if (refused !== undefined) {
        changes.push({ provider: 'apps', action: 'missing', item: name, detail: refused });
        continue;
      }
      // Without a capture of brew, the brew planner plans no tap, so the cask waits for none: its
      // own probe then says that brew is not installed.
      const { requires, ...reported } =
        brew === undefined ? { requires: [] } : tapRequirement(cask, taps, brew.taps);
      const planned = { op: operation(brewCask, { cask }, requires), ...reported };
      const app = byName.get(name);
      if (app === undefined) {
        changes.push({
          provider: 'apps',
          action: 'install',
          item: name,
          detail: `brew install --cask ${cask}`,
          ...planned,
        });
      } else {
        changes.push({
          provider: 'apps',
          action: 'convert',
          item: name,
          detail: `installed ${app.source === 'app-store' ? 'from the App Store' : 'by hand'}; the ${cask} cask takes it over`,
          ...planned,
        });
      }
    }
    for (const { name, bundleId } of declared.appStore) {
      const app = apps.find((a) => a.bundleId === bundleId);
      if (app === undefined) {
        changes.push({
          provider: 'apps',
          action: 'install',
          item: name,
          detail: `Mac App Store (${bundleId})`,
        });
      }
    }
    for (const app of apps) {
      if (appDeclaration(declared, app) === null) {
        changes.push({
          provider: 'apps',
          action: 'unmanaged',
          item: app.name,
          detail: `${app.source}, not declared`,
        });
      }
    }
    return changes;
  },
};
