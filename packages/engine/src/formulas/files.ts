import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { FileInfo, Executor } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Drift, Formula, Probed, FormulaContext } from '../formula/formula.js';

const permissions = z.number().int().min(0).max(0o777);
export const requestedFileMode = permissions.min(
  0o400,
  'the owner must be able to read the file so the Agent can verify its contents and check for drift',
);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const destination = z.strictObject({
  /** Home-relative: `~/.profile`. */
  path: z.string().startsWith('~/'),
  /** The captured file hash, link target hash or absence. */
  replaces: z.union([z.string(), z.strictObject({ targetHash: digest })]).nullable(),
  replacesMode: permissions.optional(),
});
const fileInputs = destination.extend({
  content: z.string(),
  mode: requestedFileMode.optional(),
  /** Syntax-check the content with this shell before writing. */
  syntax: z.enum(['zsh', 'bash']).optional(),
});

export type FileInputs = z.infer<typeof fileInputs>;

/** What is at the path: nothing, or a file with its hash and permission bits. */
export type FileFound = { exists: false } | { exists: true; sha256: string; mode: number };

/** The recorded form of a file (ADR-0032): its hash, never its content, and the bits declared. */
const fileRecorded = z.strictObject({
  path: z.string().startsWith('~/'),
  sha256: digest,
  mode: requestedFileMode.optional(),
});

/**
 * What an owned file is at a path, for the probes that own one: nothing, a shape that is not a
 * file, or a file with its hash and the mode as `stat` gives it. A file that vanishes between the
 * stat and the read has no bytes, and `bytes` is null.
 */
export type OwnedFileRead =
  | { kind: 'missing' }
  | { kind: 'not-file'; info: FileInfo }
  | { kind: 'file'; bytes: Uint8Array | null; sha256: string | null; mode: number };

/** Stat the path, refuse what is not a file, and read and hash what is. */
export async function readOwnedFile(executor: Executor, path: string): Promise<OwnedFileRead> {
  const info = await executor.stat(path);
  if (info === null) {
    return { kind: 'missing' };
  }
  if (info.type !== 'file') {
    return { kind: 'not-file', info };
  }
  const bytes = await executor.readFile(path);
  return {
    kind: 'file',
    bytes,
    sha256: bytes === null ? null : sha256(bytes),
    mode: info.mode,
  };
}

/**
 * What is at a path, for a drift probe: nothing, or a file with its hash and its mode as `stat`
 * gives it. A link, a folder, or anything else there is a shape no recorded file has. `shown`
 * names the path.
 */
export async function fileState(
  executor: Executor,
  path: string,
  shown: string,
): Promise<Probed<FileFound>> {
  const read = await readOwnedFile(executor, path);
  if (read.kind === 'not-file') {
    return {
      known: false,
      reason: `a ${read.info.type} is at ${shown}, not a file`,
      findings: { path: shown, type: read.info.type, linkTarget: read.info.linkTarget },
    };
  }
  return read.kind === 'file' && read.sha256 !== null
    ? { known: true, found: { exists: true, sha256: read.sha256, mode: read.mode } }
    : { known: true, found: { exists: false } };
}

type Destination = z.infer<typeof destination>;
type Entry = FileFound | { exists: true; targetHash: string };

async function inspect(ctx: FormulaContext, shown: string): Promise<Probed<Entry>> {
  const read = await readOwnedFile(ctx.executor, resolvePath(ctx.executor, shown));
  if (read.kind === 'missing') {
    return { known: true, found: { exists: false } };
  }
  if (read.kind === 'not-file') {
    if (read.info.type === 'symlink' && read.info.linkTarget !== null) {
      return { known: true, found: { exists: true, targetHash: sha256(read.info.linkTarget) } };
    }
    return {
      known: false,
      reason: `a ${read.info.type} is at ${shown}`,
      findings: { path: shown, type: read.info.type },
    };
  }
  if (read.sha256 === null) {
    throw new Error(`${shown} changed while reading it; run handspike plan again`);
  }
  return { known: true, found: { exists: true, sha256: read.sha256, mode: read.mode & 0o777 } };
}

function expected(inputs: Destination, found: Entry) {
  if (!found.exists) {
    return inputs.replaces === null;
  }
  if ('targetHash' in found) {
    return typeof inputs.replaces === 'object' && inputs.replaces?.targetHash === found.targetHash;
  }
  return (
    inputs.replaces === found.sha256 &&
    (inputs.replacesMode === undefined || inputs.replacesMode === found.mode)
  );
}

/** Check against capture before the backup and against the live probe after it. */
async function prepare(ctx: FormulaContext, inputs: Destination, found: Entry) {
  const path = resolvePath(ctx.executor, inputs.path);
  const changed = `${inputs.path} changed since the plan${found.exists ? '' : ': deleted'}; run handspike plan again`;
  if (!expected(inputs, found)) {
    throw new Error(`${changed}; found ${JSON.stringify(found)}`);
  }
  const backup = await ctx.backup(path);
  const current = await inspect(ctx, inputs.path);
  if (!current.known || !isDeepStrictEqual(found, current.found)) {
    throw new Error(changed);
  }
  return { path, saved: backup === null ? '' : `; backup in ${backup}` };
}

const fileOperation = z.union([fileInputs, destination.extend({ state: z.literal('absent') })]);
type FileOperation = z.infer<typeof fileOperation>;

/** One file write, or explicit absence of either kind of entry at this path. */
export const filesFile: Formula<FileOperation, Entry> = {
  name: 'files.file',
  version: 3,
  privilege: 'user',
  inputs: fileOperation,
  subject: (inputs) => inputs.path,
  describe: (inputs) => `${'state' in inputs ? 'remove' : 'write'} ${inputs.path}`,
  probe: (ctx, inputs) => inspect(ctx, inputs.path),
  check: (inputs, found) =>
    'state' in inputs
      ? !found.exists
      : found.exists &&
        'sha256' in found &&
        found.sha256 === sha256(inputs.content) &&
        (inputs.mode === undefined || inputs.mode === found.mode),
  drift: {
    recorded: fileRecorded,
    record: (inputs) =>
      'state' in inputs
        ? null
        : {
            path: inputs.path,
            sha256: sha256(inputs.content),
            ...(inputs.mode === undefined ? {} : { mode: inputs.mode }),
          },
    probe: (ctx, recorded) => inspect(ctx, recorded.path),
    holds: (recorded, found) =>
      found.exists &&
      'sha256' in found &&
      found.sha256 === recorded.sha256 &&
      (recorded.mode === undefined || recorded.mode === found.mode),
  } satisfies Drift<FileOperation, Entry, z.infer<typeof fileRecorded>>,
  async apply(ctx, inputs, found) {
    if ('state' in inputs) {
      const { path, saved } = await prepare(ctx, inputs, found);
      await ctx.executor.unlink(path);
      return { ok: true, detail: `removed ${inputs.path}${saved}` };
    }
    if (inputs.syntax !== undefined) {
      const checked = await ctx.executor.run(inputs.syntax, ['-n'], { input: inputs.content });
      if (checked === undefined) {
        return { ok: false, detail: `${inputs.syntax} is not installed to check the file` };
      }
      if (checked.code !== 0) {
        return { ok: false, detail: `${inputs.syntax} -n rejected it: ${errorLines(checked)}` };
      }
    }
    const { path, saved } = await prepare(ctx, inputs, found);
    const mode = inputs.mode ?? (found.exists && 'mode' in found ? found.mode : 0o644);
    await ctx.executor.writeFile(path, inputs.content, mode);
    return { ok: true, detail: `wrote ${Buffer.byteLength(inputs.content)} bytes${saved}` };
  },
};

const linkInputs = destination.extend({ target: z.string() });
const linkRecorded = z.strictObject({ path: destination.shape.path, targetHash: digest });
type LinkInputs = z.infer<typeof linkInputs>;

export const filesLink: Formula<LinkInputs, Entry> = {
  name: 'files.link',
  version: 1,
  privilege: 'user',
  inputs: linkInputs,
  subject: (inputs) => inputs.path,
  describe: (inputs) => `link ${inputs.path} to ${inputs.target}`,
  probe: (ctx, inputs) => inspect(ctx, inputs.path),
  check: (inputs, found, home) =>
    found.exists &&
    'targetHash' in found &&
    found.targetHash === sha256(resolvePath({ home }, inputs.target)),
  drift: {
    recorded: linkRecorded,
    record: (inputs, _found, home) => ({
      path: inputs.path,
      targetHash: sha256(resolvePath({ home }, inputs.target)),
    }),
    probe: (ctx, recorded) => inspect(ctx, recorded.path),
    holds: (recorded, found) =>
      found.exists && 'targetHash' in found && found.targetHash === recorded.targetHash,
  } satisfies Drift<LinkInputs, Entry, z.infer<typeof linkRecorded>>,
  async apply(ctx, inputs, found) {
    const target = resolvePath(ctx.executor, inputs.target);
    const { path, saved } = await prepare(ctx, inputs, found);
    await ctx.executor.writeLink(path, target);
    return { ok: true, detail: `linked ${inputs.path} to ${inputs.target}${saved}` };
  },
};

/** The two formulas share one destination. Only its most recent check can hold. */
export function otherFileThing(thing: string): string | undefined {
  for (const [current, other] of [
    [filesFile.name, filesLink.name],
    [filesLink.name, filesFile.name],
  ] as const) {
    if (thing.startsWith(`${current}:~/`)) {
      return other + thing.slice(current.length);
    }
  }
  return undefined;
}
