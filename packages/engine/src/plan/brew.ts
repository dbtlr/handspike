import { withoutUserInfo } from '../capture/redact.js';
import { operation } from '../formula/formula.js';
import {
  brewCask,
  brewFormula,
  brewTap,
  caskIs,
  caskNamesake,
  formulaIs,
  formulaNamesake,
  sameTap,
  tapRemoteHolds,
} from '../formulas/brew.js';
import { document, packagesSchema } from './schemas.js';
import { inCapturedForm, observed } from './types.js';
import type { Change, Observations, Planner } from './types.js';

/** What the packages.brew provider captured. Formulae and casks go by their full name or token. */
export type BrewObservation = {
  taps: ObservedTap[];
  formulae: {
    name: string;
    tap: string | null;
    aliases?: string[];
    oldnames?: string[];
  }[];
  casks?: { name: string; tap: string | null; old_tokens?: string[] }[];
  outdated?: { name: string; current: string | null; latest: string }[];
};

/**
 * What the packages.brew provider captured. State an older handspike saved lists a tap as a bare
 * name, with no remote to compare, so it is refused with what to do instead of read as it is.
 */
export function observedBrew(observations: Observations): BrewObservation | undefined {
  const current = observed<BrewObservation>(observations, 'packages.brew');
  if (current?.taps.some((tap: unknown) => typeof tap === 'string') === true) {
    throw new Error(
      'the saved packages.brew state is from an older handspike, which recorded no tap remotes: run handspike capture, then plan again',
    );
  }
  return current;
}

/** A tap capture read from `brew tap-info`, with the remote it was cloned from. */
type ObservedTap = { name: string; remote: string | null };
type DeclaredTap = { name: string; url?: string | undefined };

/** The tap a full name (`user/repo/name`) belongs to, or null for a core formula or cask. */
function tapOf(name: string): string | null {
  const parts = name.split('/');
  return parts.length === 3 ? `${parts[0]}/${parts[1]}` : null;
}

/**
 * True when capture saw the declared tap installed, from its `url` when it has one. Capture records
 * the remote in the `~/` form, so the url is compared in it (ADR-0039).
 */
const tapHolds = (
  tap: DeclaredTap,
  observedTaps: readonly ObservedTap[],
  home: string | undefined,
) => {
  // Without a user or token, then in the `~/` form, as capture records a remote.
  const url = tap.url === undefined ? undefined : inCapturedForm(withoutUserInfo(tap.url), home);
  return observedTaps.some((t) => sameTap(t.name, tap.name) && tapRemoteHolds(url, t.remote));
};

/** The brew planner's provider id, which a cask the apps planner plans names for its tap. */
const brewProvider = 'packages.brew';

/**
 * A formula or cask from a tap the layers declare waits for that tap's operation, or has it
 * reported already true when capture saw the tap holding. Both brew planners use it, and the tap
 * is the brew planner's to plan, so a run of the apps planner alone drops the requirement.
 */
export function tapRequirement(
  name: string,
  declaredTaps: readonly DeclaredTap[],
  observedTaps: readonly ObservedTap[],
  home: string | undefined,
): { requires: string[]; satisfied?: string[]; plannedBy?: Record<string, string> } {
  const tap = tapOf(name);
  const declared = tap === null ? undefined : declaredTaps.find((t) => sameTap(t.name, tap));
  if (declared === undefined) {
    return { requires: [] };
  }
  const id = `${brewTap.name}:${declared.name}`;
  return {
    requires: [id],
    ...(tapHolds(declared, observedTaps, home) ? { satisfied: [id] } : {}),
    plannedBy: { [id]: brewProvider },
  };
}

/** A captured formula in the names `formulaIs` reads. */
const formulaNames = (f: BrewObservation['formulae'][number]) => ({ ...f, full_name: f.name });

/** A captured cask in the names `caskIs` reads. */
const caskNames = (c: NonNullable<BrewObservation['casks']>[number]) => ({
  ...c,
  full_token: c.name,
});

/** True when capture saw a cask the declared token means. */
export const caskInstalled = (cask: string, current: Pick<BrewObservation, 'casks'> | undefined) =>
  (current?.casks ?? []).some((c) => caskIs(cask, caskNames(c)));

/** Why a declared cask that is not installed is refused and not planned, or undefined (`caskNamesake`). */
export const caskRefused = (cask: string, current: Pick<BrewObservation, 'casks'> | undefined) =>
  caskNamesake(cask, (current?.casks ?? []).map(caskNames));

export const brewPlanner: Planner = {
  provider: brewProvider,
  async plan(composed, observations, home) {
    const { brew } = document(composed.data, 'packages', packagesSchema);
    if (brew.formulae.length === 0 && brew.taps.length === 0 && brew.casks.length === 0) {
      return [];
    }
    const current = observedBrew(observations);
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
    // A tap from another remote than its url is planned, so its operation fails as an unknown shape.
    for (const tap of brew.taps) {
      if (!tapHolds(tap, current.taps, home)) {
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: tap.name,
          detail: 'tap',
          op: operation(
            brewTap,
            tap.url === undefined ? { tap: tap.name } : { tap: tap.name, url: tap.url },
          ),
        });
      }
    }
    const requiring = (name: string) => tapRequirement(name, brew.taps, current.taps, home);
    const outdated = new Map((current.outdated ?? []).map((o) => [o.name, o]));
    for (const name of brew.formulae) {
      const installed = current.formulae.find((f) => formulaIs(name, formulaNames(f)));
      const { requires, ...reported } = requiring(name);
      const planned = { op: operation(brewFormula, { name, latest: true }, requires), ...reported };
      // `brew outdated` names a formula by its full name.
      const old = installed === undefined ? undefined : outdated.get(installed.name);
      const refused =
        installed === undefined
          ? formulaNamesake(name, current.formulae.map(formulaNames))
          : undefined;
      if (refused !== undefined) {
        // The same refusal the formula's probe makes, said in the plan, where nothing is tried.
        changes.push({ provider: 'packages.brew', action: 'missing', item: name, detail: refused });
      } else if (installed === undefined) {
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: name,
          detail: 'formula',
          ...planned,
        });
      } else if (old !== undefined) {
        changes.push({
          provider: 'packages.brew',
          action: 'update',
          item: name,
          detail: `${old.current ?? '?'} → ${old.latest}`,
          ...planned,
        });
      }
    }
    // Casks update themselves, so only missing ones are planned. Undeclared app casks are reported by apps.
    for (const cask of brew.casks) {
      const refused = caskInstalled(cask, current) ? undefined : caskRefused(cask, current);
      if (refused !== undefined) {
        changes.push({ provider: 'packages.brew', action: 'missing', item: cask, detail: refused });
      } else if (!caskInstalled(cask, current)) {
        const { requires, ...reported } = requiring(cask);
        changes.push({
          provider: 'packages.brew',
          action: 'install',
          item: cask,
          detail: 'cask',
          op: operation(brewCask, { cask }, requires),
          ...reported,
        });
      }
    }
    for (const { name } of current.taps) {
      if (!brew.taps.some((t) => sameTap(t.name, name))) {
        changes.push({ provider: 'packages.brew', action: 'unmanaged', item: name, detail: 'tap' });
      }
    }
    for (const formula of current.formulae) {
      if (!brew.formulae.some((name) => formulaIs(name, formulaNames(formula)))) {
        changes.push({
          provider: 'packages.brew',
          action: 'unmanaged',
          item: formula.name,
          detail: 'formula installed on request',
        });
      }
    }
    return changes;
  },
};
