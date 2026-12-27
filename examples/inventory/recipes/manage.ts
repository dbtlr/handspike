import { defineChanges } from '@handspike/api/recipe.js';
import type { Step } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { findBrew, installed } from './native.js';
import type { Kind, Probe } from './native.js';

const tap = z.string().regex(/^[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*$/u);
const token = z
  .string()
  .regex(/^(?:[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*\/)?[a-z0-9_][a-z0-9_+@.-]*$/u);
export const input = z.strictObject({
  casks: z.array(token).optional(),
  formulae: z.array(token).optional(),
  taps: z.array(tap).optional(),
});
export const state = z.strictObject({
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
  if (!prior) {
    throw new Error('Expected a managed item');
  }
  const origin = prior.adopted ? 'adopted' : 'installed';
  const reason = `Last selection lost. Originally ${origin}. Last verified for ${prior.sources.join(', ')}.`;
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
// Read the installed dependency graph once. Only reorder formulae in the reviewed removal set.
async function orderedSteps(steps: Step[], probe: Probe) {
  const sorted = steps.toSorted((a, b) => order(a) - order(b) || a.key.localeCompare(b.key));
  const removing = sorted.filter((s) => s.action === 'uninstall' && s.key.startsWith('formula:'));
  if (removing.length < 2) {
    return sorted;
  }
  const pending = new Map(removing.map((s) => [item(s.key).name, s]));
  const report = await probe.read([
    'deps',
    '--installed',
    '--formula',
    '--full-name',
    '--for-each',
    ...pending.keys(),
  ]);
  const blocked = { blocked: 'Cannot establish the installed formula dependency order.' };
  if (!report) {
    return blocked;
  }
  const deps = new Map<string, string[]>();
  for (const line of report.split(/\r?\n/u)) {
    const [name, values, ...extra] = line.split(':');
    if (!name || !pending.has(name) || deps.has(name) || values === undefined || extra.length) {
      return blocked;
    }
    deps.set(name, values.trim().split(/\s+/u).filter(Boolean));
  }
  if (deps.size !== pending.size) {
    return blocked;
  }
  const ordered: Step[] = [];
  while (pending.size) {
    const needed = new Set([...pending.keys()].flatMap((name) => deps.get(name)!));
    const previous = pending.size;
    for (const [name, step] of pending) {
      if (!needed.has(name)) {
        ordered.push(step);
        pending.delete(name);
      }
    }
    if (previous === pending.size) {
      return blocked;
    }
  }
  let index = 0;
  return sorted.map((s) =>
    s.action === 'uninstall' && s.key.startsWith('formula:') ? ordered[index++]! : s,
  );
}

function command(kind: Kind, name: string, add: boolean) {
  if (kind === 'tap') {
    return [add ? 'tap' : 'untap', name];
  }
  return [add ? 'install' : 'uninstall', `--${kind}`, name];
}

// Homebrew can upgrade dependencies even with HOMEBREW_NO_INSTALL_UPGRADE.
// Check only during apply: some versions trust named formulae even in dry runs.
async function installRefusal(probe: Probe, args: string[], kind: Kind) {
  const output = await probe.read([...args, '--dry-run']);
  const unknown =
    'Cannot confirm an install-only Homebrew transaction. Check tap trust and brew install --dry-run.';
  if (!output) {
    return unknown;
  }
  if (/would upgrade|->/iu.test(output)) {
    return 'Homebrew would upgrade an installed package. Resolve the dependency separately and plan again.';
  }
  const target = `==> Would install 1 ${kind}:`;
  const lines = output.trim().split(/\r?\n/u);
  if (lines[0] !== target) {
    return unknown;
  }
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('==>')) {
      continue;
    }
    const next = lines[index + 1];
    if (!next?.trim() || next.startsWith('==>')) {
      return unknown;
    }
    if (
      line !== target &&
      !/^==> Would install [1-9]\d* dependenc(?:y|ies) for .+:$/u.test(line) &&
      !/^==> [1-9]\d* homebrew\/core formulae? that would build from source:$/u.test(line)
    ) {
      return unknown;
    }
  }
  return null;
}

export function brewChanges(discover: () => Probe | null = findBrew) {
  return defineChanges({
    async apply(step, { groups, managed }) {
      const { key, action } = step;
      const { kind, name } = item(key);
      const probe = discover();
      const current = probe ? await installed(probe, kind) : undefined;
      const add = action === 'install';
      const alreadyPresent = add && current?.has(name) === true;
      if (
        !probe ||
        !current ||
        (!alreadyPresent && !Bun.deepEquals(snapshot(current.get(name)), step.before))
      ) {
        return {
          outcome: 'failed',
          reason: 'Installation changed or could not be checked. Plan again.',
        };
      }
      let versions = current.get(name);
      if ((add && !alreadyPresent) || action === 'uninstall') {
        const args = command(kind, name, add);
        if (add && kind !== 'tap') {
          const reason = await installRefusal(probe, args, kind);
          if (reason) {
            return { outcome: 'failed', reason };
          }
        }
        const ok = (await probe.read(args)) !== undefined;
        const fresh = await installed(probe, kind);
        if (!fresh) {
          return { outcome: 'uncertain', reason: 'Cannot verify the Homebrew result.' };
        }
        versions = fresh.get(name);
        if (ok && add && !versions) {
          return {
            outcome: 'uncertain',
            reason:
              'Check for an alias and use the canonical name from brew list --full-name or brew tap.',
          };
        }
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
      const after = add
        ? { ...snapshot(versions), installCommandRan: !alreadyPresent }
        : snapshot(versions);
      if (!versions || action === 'hand-back') {
        return { after, outcome: 'verified', state: null };
      }
      const sources = selections(groups).get(key)!;
      const adopted = managed[key]?.adopted ?? (alreadyPresent || action === 'adopt');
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
        const step = propose(key, list.get(name), wanted.get(key), managed[key], handBack);
        if (
          kind !== 'tap' &&
          step.action === 'install' &&
          [...list.keys()].some((n) => n.split('/').at(-1) === name.split('/').at(-1))
        ) {
          return { blocked: 'A package token has a different tap. Check full names.' };
        }
        steps.push(step);
      }
      return orderedSteps(steps, probe);
    },
    state,
  });
}
