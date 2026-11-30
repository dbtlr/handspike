import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { FileInfo } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Formula } from '../formula/formula.js';

const fileInputs = z.strictObject({
  /** Home-relative: `~/.zshrc`. */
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

/**
 * One file handspike owns in the home folder, with its whole content (ADR-0024). A file that is
 * neither the content nor the one the plan saw was changed by someone else since the plan, and a
 * link, a folder, or anything else at the path is a shape it does not know: both fail, untouched.
 */
export const filesFile: Formula<FileInputs, FileFound> = {
  name: 'files.file',
  version: 1,
  privilege: 'user',
  inputs: fileInputs,
  subject: (inputs) => inputs.path,
  describe: (inputs) => `write ${inputs.path}`,
  async probe(ctx, inputs) {
    const path = resolvePath(ctx.executor, inputs.path);
    const info: FileInfo | null = await ctx.executor.stat(path);
    if (info === null) {
      return inputs.replaces === null
        ? { known: true, found: { exists: false } }
        : {
            known: false,
            reason: `${inputs.path} changed since the plan: deleted; run handspike plan again`,
            findings: { path: inputs.path, exists: false, planSaw: inputs.replaces },
          };
    }
    if (info.type !== 'file') {
      return {
        known: false,
        reason: `a ${info.type} is at ${inputs.path}, not a file`,
        findings: { path: inputs.path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    const bytes = await ctx.executor.readFile(path);
    const hash = sha256(bytes ?? new Uint8Array());
    const mode = info.mode & 0o777;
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
