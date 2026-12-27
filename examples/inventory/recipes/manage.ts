import { defineChanges } from '@handspike/api/recipe.js';
import type { Step } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { findBrew, installed } from './native.js';
import type { Kind, Probe } from './native.js';

const tap = z.string().regex(/^[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*$/u);
const token = z
  .string()
  .regex(/^(?:[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*\/)?[a-z0-9_][a-z0-9_+@.-]*$/u);
const input = z.strictObject({
  casks: z.array(token).optional(),
  formulae: z.array(token).optional(),
  taps: z.array(tap).optional(),
});
const state = z.strictObject({
  adopted: z.boolean(),
  sources: z.array(z.string()),
  versions: z.array(z.string()),
});
type State = z.infer<typeof state>;
const kinds = ['tap', 'formula', 'cask'] as const;
function selections(groups: Record<string, z.infer<typeof input>>) {
  const wanted = new Map<string, string[]>();
  for (const [group, items] of Object.entries(groups)) {
    const byKind = { cask: items.casks, formula: items.formulae, tap: items.taps };
    for (const kind of kinds) {
      for (const name of byKind[kind] ?? []) {
        const key = `${kind}:${name}`;
        const sources = wanted.get(key) ?? [];
        if (!sources.includes(group)) {
          sources.push(group);
        }
        wanted.set(key, sources);
      }
    }
  }
  return wanted;
}
function item(key: string) {
  const kind = z.enum(kinds).parse(key.split(':')[0]);
  const name = (kind === 'tap' ? tap : token).parse(key.slice(kind.length + 1));
  return { kind, name };
}
function snapshot(versions: string[] | undefined) {
  return { installed: versions !== undefined, versions: versions ?? [] };
}
function propose(
  key: string,
  versions: string[] | undefined,
  sources: string[] | undefined,
  prior: State | undefined,
  handBack: boolean,
): Step {
  const before = snapshot(versions);
  if (sources) {
    const reason = `Selected by ${sources.join(', ')}.`;
    if (handBack) {
      return { action: null, before, key, reason };
    }
    if (!versions) {
      return {
        action: 'install',
        before,
        key,
        reason: prior ? `${reason} Missing locally after previous verification.` : reason,
      };
    }
    if (!prior) {
      return { action: 'adopt', before, key, reason };
    }
    const drift = Bun.deepEquals(versions, prior.versions)
      ? ''
      : ` Version drift from ${prior.versions.join(', ')}.`;
    return { action: null, before, key, reason: reason + drift };
  }
  const reason = `Last selection lost. Previously ${
    prior?.adopted ? 'adopted' : 'installed'
  } for ${prior?.sources.join(', ')}.`;
  if (handBack) {
    return { action: 'hand-back', before, key, reason };
  }
  return {
    action: versions ? 'uninstall' : 'release',
    before,
    key,
    reason: versions ? reason : `${reason} Already absent.`,
  };
}

function order(step: Step) {
  if (step.action === 'uninstall') {
    return step.key.startsWith('tap:') ? 3 : 2;
  }
  return step.key.startsWith('tap:') ? 0 : 1;
}
function command(kind: Kind, name: string, add: boolean) {
  if (kind === 'tap') {
    return [add ? 'tap' : 'untap', name];
  }
  return [add ? 'install' : 'uninstall', `--${kind}`, name];
}

export function brewChanges(discover: () => Probe | null = findBrew) {
  return defineChanges({
    async apply(step, { groups, managed }) {
      const { key, action } = step;
      const { kind, name } = item(key);
      const probe = discover();
      const current = probe ? await installed(probe, kind) : undefined;
      if (!probe || !current || !Bun.deepEquals(snapshot(current.get(name)), step.before)) {
        return {
          outcome: 'failed',
          reason: 'Installation changed or could not be checked. Plan again.',
        };
      }
      let versions = current.get(name);
      const add = action === 'install';
      if (add || action === 'uninstall') {
        const ok = (await probe.read(command(kind, name, add))) !== undefined;
        const fresh = await installed(probe, kind);
        if (!fresh) {
          return { outcome: 'uncertain', reason: 'Cannot verify the Homebrew result.' };
        }
        versions = fresh.get(name);
        if (Boolean(versions) !== add) {
          return {
            outcome: 'failed',
            reason: `Homebrew did not complete the requested ${action}. Check dependencies and permissions.`,
          };
        }
        if (!ok) {
          return {
            outcome: 'uncertain',
            reason: 'Homebrew reported an error despite a changed listing.',
          };
        }
      }
      const after = snapshot(versions);
      if (!versions || action === 'hand-back') {
        return { after, outcome: 'verified', state: null };
      }
      const sources = selections(groups).get(key)!;
      const adopted = managed[key]?.adopted ?? action === 'adopt';
      return { after, outcome: 'verified', state: { adopted, sources, versions } };
    },
    input,
    async plan({ groups, managed, handBack }) {
      const probe = discover();
      if (!probe) {
        return { blocked: 'Homebrew not found in standard prefixes.' };
      }
      const wanted = selections(groups);
      const keys = new Set([...wanted.keys(), ...Object.keys(managed)]);
      const lists = await Promise.all(
        kinds.map(async (kind) => [kind, await installed(probe, kind)] as const),
      );
      const byKind = new Map(lists);
      if (lists.some(([, list]) => !list)) {
        return { blocked: 'Incomplete Homebrew listing.' };
      }
      const steps: Step[] = [];
      for (const key of keys) {
        const { kind, name } = item(key);
        const list = byKind.get(kind)!;
        if (
          kind !== 'tap' &&
          !list.has(name) &&
          [...list.keys()].some((n) => n.split('/').at(-1) === name.split('/').at(-1))
        ) {
          return { blocked: 'A package token has a different tap. Check full names.' };
        }
        steps.push(propose(key, list.get(name), wanted.get(key), managed[key], handBack));
      }
      return steps.toSorted((a, b) => order(a) - order(b) || a.key.localeCompare(b.key));
    },
    state,
  });
}
