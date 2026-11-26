import { document, packagesSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

type BrewObservation = {
  taps: string[];
  formulae: { name: string }[];
  casks?: { name: string }[];
  outdated?: { name: string; current: string | null; latest: string }[];
};

export const brewPlanner: Planner = {
  provider: 'packages.brew',
  async plan(composed, observations) {
    const { brew } = document(composed.data, 'packages', packagesSchema);
    if (brew.formulae.length === 0 && brew.taps.length === 0 && brew.casks.length === 0) {
      return [];
    }
    const current = observed<BrewObservation>(observations, 'packages.brew');
    if (current === undefined) {
      return [
        {
          provider: 'packages.brew',
          action: 'install',
          item: 'homebrew',
          detail: 'Homebrew itself, before any formula',
        },
      ];
    }
    const changes: Change[] = [];
    const taps = new Set(current.taps);
    const formulae = new Set(current.formulae.map((f) => f.name));
    const outdated = new Map((current.outdated ?? []).map((o) => [o.name, o]));
    for (const { name, url } of brew.taps) {
      if (!taps.has(name)) {
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: name,
          detail: 'tap',
          op: { kind: 'brew-tap', tap: name, ...(url === undefined ? {} : { url }) },
        });
      }
    }
    for (const name of brew.formulae) {
      const old = outdated.get(name);
      if (!formulae.has(name)) {
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: name,
          detail: 'formula',
          op: { kind: 'brew-install', formulae: [name] },
        });
      } else if (old !== undefined) {
        changes.push({
          provider: 'packages.brew',
          action: 'update',
          item: name,
          detail: `${old.current ?? '?'} → ${old.latest}`,
          op: { kind: 'brew-upgrade', formulae: [name] },
        });
      }
    }
    // Casks update themselves, so only missing ones are planned. Undeclared app casks are reported by apps.
    const casks = new Set((current.casks ?? []).map((c) => c.name));
    for (const cask of brew.casks) {
      if (!casks.has(cask)) {
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: cask,
          detail: 'cask',
          op: { kind: 'brew-cask', cask, adopt: false },
        });
      }
    }
    const declared = new Set([...brew.taps.map((t) => t.name), ...brew.formulae]);
    for (const tap of taps) {
      if (!declared.has(tap)) {
        changes.push({ provider: 'packages.brew', action: 'unmanaged', item: tap, detail: 'tap' });
      }
    }
    for (const name of formulae) {
      if (!declared.has(name)) {
        changes.push({
          provider: 'packages.brew',
          action: 'unmanaged',
          item: name,
          detail: 'formula installed on request',
        });
      }
    }
    return changes;
  },
};
