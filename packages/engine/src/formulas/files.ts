import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { FileInfo, Executor } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Drift, Formula, Probed } from '../formula/formula.js';

const fileInputs = z.strictObject({
  /** Home-relative: `~/.profile`. */
  path: z.string().startsWith('~/'),
  content: z.string(),
  /** Permission bits to set, such as 0o755 for a script. Absent keeps the file's own, or 0o644 for a new one. */
  mode: z.number().int().min(0).max(0o777).optional(),
  /** The sha256 of the file the plan saw, or null when it saw no file. */
  replaces: z.string().nullable(),
  /** Syntax-check the content with this shell before writing. */
  syntax: z.enum(['zsh', 'bash']).optional(),
});

export type FileInputs = z.infer<typeof fileInputs>;

/** What is at the path: nothing, or a file with its hash and permission bits. */
export type FileFound = { exists: false } | { exists: true; sha256: string; mode: number };

/** The recorded form of a file (ADR-0032): its hash, never its content, and the bits declared. */
const fileRecorded = z.strictObject({
  path: z.string().startsWith('~/'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.number().int().min(0).max(0o777).optional(),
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

/**
 * One file handspike owns in the home folder, with its whole content (ADR-0024). A file that is
 * neither the content nor the one the plan saw was changed by someone else since the plan, and a
 * link, a folder, or anything else at the path is a shape it does not know: both fail, untouched.
 */
export const filesFile: Formula<FileInputs, FileFound> = {
  name: 'files.file',
  version: 2,
  privilege: 'user',
  inputs: fileInputs,
  subject: (inputs) => inputs.path,
  describe: (inputs) => `write ${inputs.path}`,
  async probe(ctx, inputs) {
    const path = resolvePath(ctx.executor, inputs.path);
    const read = await readOwnedFile(ctx.executor, path);
    if (read.kind === 'missing') {
      return inputs.replaces === null
        ? { known: true, found: { exists: false } }
        : {
            known: false,
            reason: `${inputs.path} changed since the plan: deleted; run handspike plan again`,
            findings: { path: inputs.path, exists: false, planSaw: inputs.replaces },
          };
    }
    if (read.kind === 'not-file') {
      const { info } = read;
      return {
        known: false,
        reason: `a ${info.type} is at ${inputs.path}, not a file`,
        findings: { path: inputs.path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    const hash = read.sha256 ?? sha256(new Uint8Array());
    const mode = read.mode & 0o777;
    if (hash !== sha256(inputs.content) && hash !== inputs.replaces) {
      return {
        known: false,
        reason: `${inputs.path} changed since the plan; run handspike plan again`,
        findings: { path: inputs.path, sha256: hash, mode, planSaw: inputs.replaces },
      };
    }
    return { known: true, found: { exists: true, sha256: hash, mode } };
  },
  check: (inputs, found) =>
    found.exists &&
    found.sha256 === sha256(inputs.content) &&
    (inputs.mode === undefined || found.mode === inputs.mode),
  // The file's hash and declared bits: what the plan saw, the content, and its syntax are not kept.
  drift: {
    recorded: fileRecorded,
    record: (inputs) => ({
      path: inputs.path,
      sha256: sha256(inputs.content),
      ...(inputs.mode === undefined ? {} : { mode: inputs.mode }),
    }),
    probe: (ctx, recorded) =>
      fileState(ctx.executor, resolvePath(ctx.executor, recorded.path), recorded.path),
    holds: (recorded, found) =>
      found.exists &&
      found.sha256 === recorded.sha256 &&
      (recorded.mode === undefined || (found.mode & 0o777) === recorded.mode),
  } satisfies Drift<FileInputs, FileFound, z.infer<typeof fileRecorded>>,
  async apply(ctx, inputs, found) {
    if (inputs.syntax !== undefined) {
      const checked = await ctx.executor.run(inputs.syntax, ['-n'], { input: inputs.content });
      if (checked === undefined) {
        return { ok: false, detail: `${inputs.syntax} is not installed to check the file` };
      }
      if (checked.code !== 0) {
        return { ok: false, detail: `${inputs.syntax} -n rejected it: ${errorLines(checked)}` };
      }
    }
    const path = resolvePath(ctx.executor, inputs.path);
    const backup = await ctx.backup(path);
    const mode = inputs.mode ?? (found.exists ? found.mode : 0o644);
    await ctx.executor.writeFile(path, inputs.content, mode);
    const bytes = new TextEncoder().encode(inputs.content).length;
    return {
      ok: true,
      detail: `wrote ${bytes} bytes${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
