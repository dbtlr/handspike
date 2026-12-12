import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { stringify } from 'smol-toml';

import { sha256 } from '../capture/files.js';
import type { CapturedOwnedFile } from '../capture/files.js';
import { maxFileBytes, maxTotalBytes } from '../capture/sources/files.js';
import { childPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import type { Composed } from '../layers/compose.js';
import { document, looseRecord } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

/** One config file handspike owns in the home folder, from `files/` in the layers (ADR-0024). */
export type OwnedFile = {
  /** Home-relative: `~/.config/tmux/tmux.conf`. */
  path: string;
  /** The file's text, or null for a copy that is not UTF-8 text, which `files.file` cannot carry. */
  content: string | null;
  /** True for a copy whose layer source is executable, such as a script in `files/.local/bin/`. */
  executable: boolean;
  /** Where it comes from, for the plan: one layer's file, or data merged across layers. */
  source: string;
};

const prefix = 'files/';
const dataSuffix = /\.(toml|json)$/;

/** Layer-relative paths of copied files and rendered data, both keyed by their home-relative target. */
function declared(composed: Composed): Map<string, { copy?: string; data?: string }> {
  const targets = new Map<string, { copy?: string; data?: string }>();
  for (const path of composed.files.keys()) {
    if (path.startsWith(prefix)) {
      targets.set(childPath('~', path.slice(prefix.length)), { copy: path });
    }
  }
  for (const key of Object.keys(composed.data)) {
    if (!key.startsWith(prefix) || !dataSuffix.test(key)) {
      continue;
    }
    const target = childPath('~', key.slice(prefix.length));
    const prior = targets.get(target);
    if (prior?.copy !== undefined) {
      throw new InvalidFleetFileError(`layers/*/${key}.yaml`, [
        `${target} is also copied from layers/*/${prior.copy}; declare it one way`,
      ]);
    }
    targets.set(target, { data: key });
  }
  return new Map([...targets].toSorted(([a], [b]) => a.localeCompare(b)));
}

/** The home-relative paths the layers own, which capture reads. */
export const ownedFilePaths = (composed: Composed): string[] => [...declared(composed).keys()];

/** A copy's text, or null when its bytes are not valid UTF-8 and so would not survive as a string. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Renders every owned config file. A copy keeps its text as it is, and one that is not UTF-8 text
 * has no content here; data gets an handspike header where the format allows one.
 */
export async function renderFiles(composed: Composed): Promise<OwnedFile[]> {
  const rendered: OwnedFile[] = [];
  for (const [path, { copy, data }] of declared(composed)) {
    if (copy !== undefined) {
      const file = composed.files.get(copy);
      if (file === undefined) {
        continue;
      }
      const executable = (statSync(file.source).mode & 0o111) !== 0;
      rendered.push({
        path,
        content: textOf(await readFile(file.source)),
        executable,
        source: `${file.layer}/${file.path}`,
      });
    } else if (data !== undefined) {
      const value = document(composed.data, data, looseRecord);
      const content = data.endsWith('.toml')
        ? `# Managed by handspike. Do not edit: handspike apply replaces this file.\n# Edit layers/*/${data}.yaml in the handspike repository.\n\n${stringify(value)}\n`
        : `${JSON.stringify(value, null, 2)}\n`;
      rendered.push({ path, content, executable: false, source: `layers/*/${data}.yaml, merged` });
    }
  }
  return rendered;
}

/**
 * Why handspike will not write the file, or null when it can: a folder, a link, or a file capture
 * did not read, for being over its bound of one file or past its bound of all of them together.
 */
function whatStandsInTheWay(path: string, now: CapturedOwnedFile | undefined): string | null {
  if (now?.exists !== true) {
    return null;
  }
  if (now.type !== undefined) {
    const target = now.linkTarget === undefined ? '' : ` to ${now.linkTarget}`;
    return `${now.type === 'symlink' ? 'a link' : `a ${now.type}`}${target} is at ${path}, not a file; handspike will not replace it`;
  }
  if (now.sha256 === undefined && now.size !== undefined && now.size <= maxFileBytes) {
    return `${path} was not read, as capture reads at most ${maxTotalBytes} bytes of the owned files in all; handspike will not replace it`;
  }
  if (now.sha256 === undefined) {
    return `${path} is ${now.size ?? 'too many'} bytes, too long for handspike to read; it will not replace it`;
  }
  return null;
}

type FilesObservation = {
  files: CapturedOwnedFile[];
};

export const filesPlanner: Planner = {
  provider: 'files',
  async plan(composed, observations) {
    const current = new Map(
      (observed<FilesObservation>(observations, 'files')?.files ?? []).map((f) => [f.path, f]),
    );
    const changes: Change[] = [];
    for (const file of await renderFiles(composed)) {
      if (file.content === null) {
        // Reported and never written: as a string, its bytes would be replaced on the way.
        changes.push({
          provider: 'files',
          action: 'missing',
          item: file.path,
          detail: `${file.source} is not UTF-8 text, which handspike cannot write yet`,
        });
        continue;
      }
      if (Buffer.byteLength(file.content) > maxFileBytes) {
        // Reported and never written: capture would not read it back, so no later plan could
        // compare it or guard a write over it.
        changes.push({
          provider: 'files',
          action: 'missing',
          item: file.path,
          detail: `${file.source} is over the ${maxFileBytes} bytes handspike reads back of one file, so it will not write it`,
        });
        continue;
      }
      const now = current.get(file.path);
      const blocked = whatStandsInTheWay(file.path, now);
      if (blocked !== null) {
        // Reported and never written: a folder, a link, or another non-file is a shape `files.file`
        // refuses, and a file capture did not read has no hash for `replaces`, so the plan could
        // not guard the write.
        changes.push({ provider: 'files', action: 'missing', item: file.path, detail: blocked });
        continue;
      }
      const modeMatches = now?.executable === undefined || now.executable === file.executable;
      if (now?.exists === true && now.sha256 === sha256(file.content) && modeMatches) {
        continue;
      }
      const exists = now?.exists === true;
      // Set the bits whenever they differ from the source, in either direction.
      const mode = file.executable
        ? { mode: 0o755 }
        : now?.executable === true
          ? { mode: 0o644 }
          : {};
      changes.push({
        provider: 'files',
        action: exists ? 'update' : 'install',
        item: file.path,
        detail: exists ? `${file.source}; replaces the current file (backed up)` : file.source,
        file: { path: file.path, before: exists ? (now.content ?? '') : null, after: file.content },
        op: operation(filesFile, {
          path: file.path,
          content: file.content,
          replaces: exists ? (now.sha256 ?? null) : null,
          ...mode,
        }),
      });
    }
    return changes;
  },
};
