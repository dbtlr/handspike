import { stringify } from 'smol-toml';

import { sha256 } from '../capture/files.js';
import type { CapturedFileCheck, CapturedOwnedFile } from '../capture/files.js';
import { maxFileBytes, maxTotalBytes } from '../capture/sources/files.js';
import { resolvePath } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { readSource } from '../fleet/disk.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { filesFile, filesLink, filesRetire, requestedFileMode } from '../formulas/files.js';
import { packageFormula } from '../formulas/packages.js';
import { scriptThing } from '../formulas/scripts.js';
import { settingsKey } from '../formulas/settings.js';
import type { Composed } from '../layers/compose.js';
import type { Requirement } from '../layers/recipes.js';
import { substituteText } from '../layers/variables.js';
import { subject as keySubject } from '../settings/schema.js';
import { document, looseRecord } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

/** One file the Fleet configuration supplies under `files/`. */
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
    targets.set(target, { data: key });
  }
  return new Map([...targets].toSorted(([a], [b]) => a.localeCompare(b)));
}

/**
 * The operation a requirement waits for, and the planner that plans it. A key is named by its
 * file and key on the Node, so the configuration must hold the key the requirement names.
 */
export function requiredOperation(
  composed: Pick<Composed, 'keys'>,
  { step, kind }: Pick<Requirement, 'step' | 'kind'>,
): { id: string; planner: string } {
  switch (kind) {
    case undefined: {
      return { id: scriptThing(step), planner: 'scripts' };
    }
    case 'package': {
      return { id: `${packageFormula.name}:${step}`, planner: 'packages' };
    }
    case 'file': {
      return { id: `${filesFile.name}:${step}`, planner: 'files' };
    }
    case 'link': {
      return { id: `${filesLink.name}:${step}`, planner: 'files' };
    }
    case 'key': {
      const key = composed.keys?.get(step);
      if (key === undefined) {
        throw new Error(`a requirement names key ${step}, which the configuration does not hold`);
      }
      return { id: `${settingsKey.name}:${keySubject(key)}`, planner: 'keys' };
    }
    default: {
      return kind satisfies never;
    }
  }
}

/**
 * The operations a file, link, key or job that a recipe placed waits for, each named for the
 * planner that plans it. A declaration no recipe placed waits for nothing.
 */
export function placedRequirements(
  placement: { requires: readonly Pick<Requirement, 'step' | 'kind'>[] } | undefined,
  composed: Pick<Composed, 'keys'>,
): Pick<Change, 'plannedBy'> & { requires: string[] } {
  const planned = new Map(
    (placement?.requires ?? []).map((each) => {
      const { id, planner } = requiredOperation(composed, each);
      return [id, planner] as const;
    }),
  );
  const requires = [...planned.keys()];
  return requires.length ? { requires, plannedBy: Object.fromEntries(planned) } : { requires };
}

/** The home-relative paths the layers own, which capture reads. */
export const ownedFilePaths = (composed: Composed): string[] =>
  [...new Set([...declared(composed).keys(), ...composed.entries.keys()])].toSorted((a, b) =>
    a.localeCompare(b),
  );

/** A copy's text, or null when its bytes are not valid UTF-8 and so would not survive as a string. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// The files of each composition, by its sources: a copy edited between two reads would otherwise give
// a plan bytes other than the ones a release or an approval was compared with.
const renderings = new WeakMap<Composed['files'], Promise<OwnedFile[]>>();

/**
 * Only an opted-in template expands variables in plain text. Invalid UTF-8 has no content
 * here. Rendered data gets a handspike header where the format allows one. One composition is
 * rendered once.
 */
export async function renderFiles(composed: Composed): Promise<OwnedFile[]> {
  const rendering = renderings.get(composed.files) ?? render(composed);
  renderings.set(composed.files, rendering);
  return rendering;
}

async function render(composed: Composed): Promise<OwnedFile[]> {
  const rendered: OwnedFile[] = [];
  for (const [path, { copy, data }] of declared(composed)) {
    if (copy !== undefined) {
      const file = composed.files.get(copy);
      if (file === undefined) {
        continue;
      }
      const { bytes, mode } = await readSource(composed.repo, file.source);
      const text = textOf(bytes);
      const entry = composed.entries.get(path);
      const template = entry && 'template' in entry && entry.template;
      rendered.push({
        path,
        content:
          text !== null && template
            ? substituteText(text, composed.variables, `layers/${file.layer}/${file.path}`)
            : text,
        executable: (mode & 0o111) !== 0,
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
  // A recipe's content is already resolved. The template flag has no meaning there.
  for (const [path, { content, at }] of composed.recipeFiles ?? []) {
    rendered.push({ path, content, executable: false, source: `recipes.yaml: ${at}` });
  }
  return rendered.toSorted((a, b) => a.path.localeCompare(b.path));
}

/**
 * Why handspike will not write the file, or null when it can: a folder, an unidentified link, or a file capture
 * did not read, for being over its bound of one file or past its bound of all of them together.
 */
function whatStandsInTheWay(path: string, now: CapturedOwnedFile | undefined): string | null {
  if (now?.exists !== true) {
    return null;
  }
  if (now.type === 'symlink' && now.targetHash !== undefined) {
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
  /** Absent from an Agent that does not report the checks it keeps, which is planned no change to them. */
  checks?: CapturedFileCheck[];
};

/** The change that starts the check of a file or link that already matches. */
const monitoring = (path: string, op: Operation): Change => ({
  provider: 'files',
  action: 'monitor',
  item: path,
  detail: 'already matches; start checking it for drift',
  checkOnly: true,
  op,
});

function previous(now: CapturedOwnedFile | undefined) {
  if (!now?.exists) {
    return { replaces: null };
  }
  if (now.targetHash !== undefined && now.type === 'symlink') {
    return { replaces: { targetHash: now.targetHash } };
  }
  return {
    replaces: now.sha256 ?? null,
    ...(now.mode === undefined ? {} : { replacesMode: now.mode }),
  };
}

export const filesPlanner: Planner = {
  provider: 'files',
  async plan(composed, observations, home, _finishingRun, _discovered, holds) {
    const { checks, files = [] } = observed<FilesObservation>(observations, 'files') ?? {};
    const current = new Map(files.map((f) => [f.path, f]));
    const checked = new Map(checks?.map((check) => [check.path, check]));
    const changes: Change[] = [];
    const waits = (path: string) =>
      placedRequirements(composed.nativePlacements?.files.get(path), composed);
    for (const [path, entry] of composed.entries) {
      if (!('state' in entry || 'link' in entry)) {
        continue;
      }
      const now = current.get(path);
      const blocked = whatStandsInTheWay(path, now);
      if (blocked !== null) {
        changes.push({ provider: 'files', action: 'missing', item: path, detail: blocked });
        continue;
      }
      if ('state' in entry) {
        const { requires, ...plannedBy } = waits(path);
        // A step the removal waits for may create the entry, so `plan` keeps a removal that
        // found nothing when that step is in the run.
        if (now?.exists || requires.length > 0 || checked.has(path)) {
          changes.push({
            provider: 'files',
            action: 'remove',
            item: path,
            detail: now?.exists
              ? `remove ${now.type === 'symlink' ? 'link' : 'file'} (backed up)`
              : 'remove what a step it waits for creates here (backed up)',
            ...(!now?.exists && checked.has(path) ? { checkOnly: true } : {}),
            op: operation(filesFile, { path, state: 'absent', ...previous(now) }, requires),
            ...plannedBy,
          });
        }
        continue;
      }
      const target = entry.link;
      const absolute = home === undefined ? target : resolvePath({ home }, target);
      if (now?.type === 'symlink' && now.targetHash === sha256(absolute)) {
        if (checks && checked.get(path)?.targetHash !== now.targetHash) {
          changes.push(monitoring(path, operation(filesLink, { path, target, ...previous(now) })));
        }
        continue;
      }
      const convert = now?.exists && now.type !== 'symlink';
      const { requires, ...plannedBy } = waits(path);
      changes.push({
        provider: 'files',
        item: path,
        action: convert ? 'convert' : now?.exists ? 'update' : 'install',
        detail: `${convert ? 'replace file with ' : ''}link to ${target}${now?.exists ? ' (backed up)' : ''}`,
        op: operation(filesLink, { path, target, ...previous(now) }, requires),
        ...plannedBy,
      });
    }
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
        changes.push({ provider: 'files', action: 'missing', item: file.path, detail: blocked });
        continue;
      }
      const entry = composed.entries.get(file.path);
      const requested = entry && 'mode' in entry ? entry.mode : undefined;
      const modeMatches =
        requested === undefined
          ? now?.executable === undefined || now.executable === file.executable
          : now?.mode === requested;
      if (now?.exists === true && now.sha256 === sha256(file.content) && modeMatches) {
        const check = checked.get(file.path);
        // An executable source keeps the mode found, so that losing the bit is drift. With no
        // declared mode, a check of the mode an earlier write set still holds.
        const found = requestedFileMode.safeParse(now.mode).data;
        const mode = requested ?? (file.executable ? found : undefined);
        const checksMode =
          check?.mode === mode || (requested === undefined && check?.mode === now.mode);
        if (checks && !(check?.sha256 === now.sha256 && checksMode)) {
          const inputs = {
            path: file.path,
            content: file.content,
            ...previous(now),
            ...(mode === undefined ? {} : { mode }),
          };
          changes.push(monitoring(file.path, operation(filesFile, inputs)));
        }
        continue;
      }
      const exists = now?.exists === true;
      const { requires, ...plannedBy } = waits(file.path);
      // Set the bits whenever they differ from the source, in either direction.
      const mode =
        requested !== undefined
          ? { mode: requested }
          : file.executable
            ? { mode: 0o755 }
            : now?.executable === true
              ? { mode: 0o644 }
              : {};
      changes.push({
        provider: 'files',
        action: now?.type === 'symlink' ? 'convert' : exists ? 'update' : 'install',
        item: file.path,
        detail:
          (now?.type === 'symlink'
            ? `${file.source}; replace link with file (backed up)`
            : exists
              ? `${file.source}; replaces the current file (backed up)`
              : file.source) +
          (requested === undefined ? '' : `; mode ${requested.toString(8).padStart(4, '0')}`),
        op: operation(
          filesFile,
          { path: file.path, content: file.content, ...previous(now), ...mode },
          requires,
        ),
        ...plannedBy,
      });
    }
    // An Agent that lacks the retirement keeps the check until it has it.
    const owned = new Set(ownedFilePaths(composed));
    for (const path of holds?.(filesRetire) ? checked.keys() : []) {
      if (!owned.has(path)) {
        changes.push({
          provider: 'files',
          action: 'remove',
          item: path,
          detail: 'stop checking it for drift, and leave what is there',
          op: operation(filesRetire, { path }),
        });
      }
    }
    return changes.toSorted((a, b) => a.item.localeCompare(b.item));
  },
};
