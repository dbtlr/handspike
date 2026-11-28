import { readFile } from 'node:fs/promises';

import { sha256 } from '../capture/files.js';
import type { CapturedFile } from '../capture/files.js';
import { childPath } from '../executor/path.js';
import { operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import type { Composed, LayerFile } from '../layers/compose.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

/** Each owned startup file and the fragment folders it is built from. */
export const shellTargets = {
  zprofile: ['profile', 'zprofile'],
  zshrc: ['rc', 'zshrc'],
  bash_profile: ['profile', 'bash_profile'],
  bashrc: ['rc', 'bashrc'],
} as const;

export type ShellTarget = keyof typeof shellTargets;

export type RenderedFile = {
  path: string;
  /** The shell that checks the file's syntax before apply writes it. */
  syntax: 'zsh' | 'bash';
  content: string;
  fragments: string[];
};

/** The fragments for one target, ordered by `NN-` prefix, then by layer order. */
function fragmentsFor(composed: Composed, target: ShellTarget): LayerFile[] {
  const order = composed.layers.map((l) => l.name);
  const folders: readonly string[] = shellTargets[target];
  return [...composed.files.values()]
    .filter((f) => {
      const [root, folder, name] = f.path.split('/');
      return root === 'shell' && folders.includes(folder ?? '') && name !== undefined;
    })
    .toSorted((a, b) => {
      const byName = (a.path.split('/')[2] ?? '').localeCompare(b.path.split('/')[2] ?? '');
      return byName !== 0 ? byName : order.indexOf(a.layer) - order.indexOf(b.layer);
    });
}

/** Renders every startup file the layers declare. A target with no fragments is not rendered, so not owned. */
export async function renderShell(composed: Composed): Promise<RenderedFile[]> {
  const rendered: RenderedFile[] = [];
  for (const target of Object.keys(shellTargets) as ShellTarget[]) {
    const fragments = fragmentsFor(composed, target);
    if (fragments.length === 0) {
      continue;
    }
    const local = `$HOME/.${target}.local`;
    const parts = [
      `# Managed by handspike. Do not edit: handspike apply replaces this file.`,
      `# Edit the fragments under layers/*/shell/ in the handspike repository, or put machine-only lines in ~/.${target}.local.`,
    ];
    for (const fragment of fragments) {
      const text = (await readFile(fragment.source, 'utf8')).trimEnd();
      parts.push('', `# --- ${fragment.layer}/${fragment.path}`, text);
    }
    parts.push(
      '',
      '# --- machine-local, never managed by handspike',
      `[ -f "${local}" ] && . "${local}"`,
      '',
    );
    rendered.push({
      path: childPath('~', `.${target}`),
      syntax: target.startsWith('z') ? 'zsh' : 'bash',
      content: parts.join('\n'),
      fragments: fragments.map((f) => `${f.layer}/${f.path}`),
    });
  }
  return rendered;
}

type ShellObservation = {
  files: CapturedFile[];
};

export const shellPlanner: Planner = {
  provider: 'shell',
  async plan(composed, observations) {
    const current = observed<ShellObservation>(observations, 'shell');
    const files = new Map((current?.files ?? []).map((f) => [f.path, f]));
    const changes: Change[] = [];
    const rendered = await renderShell(composed);
    for (const file of rendered) {
      const now = files.get(file.path);
      const detail = `${file.fragments.length} fragment${file.fragments.length === 1 ? '' : 's'}`;
      if (now === undefined) {
        changes.push({
          provider: 'shell',
          action: 'install',
          item: file.path,
          detail,
          file: { path: file.path, before: null, after: file.content },
          op: operation(filesFile, {
            path: file.path,
            content: file.content,
            replaces: null,
            syntax: file.syntax,
          }),
        });
      } else if (now.sha256 !== sha256(file.content)) {
        changes.push({
          provider: 'shell',
          action: 'update',
          item: file.path,
          detail: `${detail}; replaces the current file (backed up)`,
          file: { path: file.path, before: now.content ?? '', after: file.content },
          op: operation(filesFile, {
            path: file.path,
            content: file.content,
            replaces: now.sha256 ?? null,
            syntax: file.syntax,
          }),
        });
      }
    }
    const owned = new Set(rendered.map((f) => f.path));
    for (const file of files.values()) {
      if (!owned.has(file.path)) {
        changes.push({
          provider: 'shell',
          action: 'unmanaged',
          item: file.path,
          detail: 'no layer declares fragments for it',
        });
      }
    }
    return changes;
  },
};
