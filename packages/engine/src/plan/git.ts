import { redactValue } from '../capture/redact.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { operation } from '../formula/formula.js';
import { gitConfig } from '../formulas/git.js';
import type { Composed } from '../layers/compose.js';
import { document, looseRecord } from './schemas.js';
import { inCapturedForm, observed } from './types.js';
import type { Change, Planner } from './types.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Sections other tools write and own: `gh auth setup-git` writes credential helpers. */
const toolManaged = ['credential.'];

/**
 * The declared keys of `gitconfig.yaml`, as git names them. `{ section: { name: value } }` or, with a
 * subsection, `{ section: { subsection: { name: value } } }`. git ignores case in section and key
 * names but not in subsections, so the first and last parts are lowercased to match what git lists.
 */
export function declaredGitConfig(composed: Composed): Map<string, string> {
  const declared = new Map<string, string>();
  const faults: string[] = [];
  const visit = (value: unknown, path: string[]): void => {
    if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, [...path, key]);
      }
      return;
    }
    const dotted = path.join('.');
    if (path.length < 2 || path.length > 3) {
      faults.push(`${dotted}: a key is section.name or section.subsection.name`);
    } else if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      faults.push(`${dotted}: a value is a string, number, or boolean`);
    } else {
      const parts = [...path];
      parts[0] = parts[0]!.toLowerCase();
      parts[parts.length - 1] = parts[parts.length - 1]!.toLowerCase();
      declared.set(parts.join('.'), String(value));
    }
  };
  visit(document(composed.data, 'gitconfig', looseRecord), []);
  if (faults.length > 0) {
    throw new InvalidFleetFileError('layers/*/gitconfig.yaml', faults);
  }
  return declared;
}

type GitObservation = {
  values: Record<string, string[]>;
};

export const gitPlanner: Planner = {
  provider: 'git',
  async plan(composed, observations, home) {
    const declared = declaredGitConfig(composed);
    if (declared.size === 0) {
      return [];
    }
    const values = observed<GitObservation>(observations, 'git')?.values ?? {};
    const changes: Change[] = [];
    for (const [key, value] of declared) {
      const now = values[key];
      // Capture records a value in the `~/` form, then redacted under its key, so the declaration is
      // compared, and shown, the same way.
      const recorded = redactValue(inCapturedForm(value, home), key);
      if (now?.length === 1 && now[0] === recorded) {
        continue;
      }
      const detail =
        now === undefined
          ? `set to ${JSON.stringify(recorded)}`
          : now.length === 1
            ? `${JSON.stringify(now[0])} → ${JSON.stringify(recorded)}`
            : `${now.length} values → ${JSON.stringify(recorded)}`;
      if (value.includes('op://')) {
        changes.push({
          provider: 'git',
          action: now === undefined ? 'install' : 'update',
          item: key,
          detail: 'uses an op:// secret; handspike cannot deliver that secret yet',
        });
        continue;
      }
      changes.push({
        provider: 'git',
        action: now === undefined ? 'install' : 'update',
        item: key,
        detail,
        op: operation(gitConfig, { key, value }),
      });
    }
    for (const key of Object.keys(values)) {
      if (!declared.has(key) && !toolManaged.some((p) => key.startsWith(p))) {
        changes.push({
          provider: 'git',
          action: 'unmanaged',
          item: key,
          detail: 'set in the global git config, not declared',
        });
      }
    }
    return changes;
  },
};
