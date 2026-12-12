import { z } from 'zod';

import { resolvePath } from '../../executor/executor.js';
import type { FileInfo } from '../../executor/executor.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { mustRun } from './shared.js';

const keyInputs = z.strictObject({
  /** The public key line the file must hold: one line, with no line break. */
  key: z
    .string()
    .min(1)
    .regex(/^[^\r\n]*$/),
});

export type AuthorizedKeyInputs = z.infer<typeof keyInputs>;

/**
 * What is at `~/.ssh` and its `authorized_keys`: nothing, or a folder, and the file's text and mode,
 * and whether one of its lines is the key.
 */
export type AuthorizedKeyFound = {
  folder: boolean;
  file: { text: string; mode: number; holds: boolean } | null;
};

const folderPath = '~/.ssh';
const filePath = '~/.ssh/authorized_keys';

/** An unknown shape for anything at `path` that is not `type`, a link included. */
function notA(type: FileInfo['type'], path: string, info: FileInfo): Probed<never> {
  return {
    known: false,
    reason: `a ${info.type} is at ${path}, not a ${type === 'directory' ? 'folder' : type}`,
    findings: { path, type: info.type, linkTarget: info.linkTarget },
  };
}

/**
 * One key among the authorized keys of the account the executor acts as (ADR-0010): the line
 * the Hub logs in with on a Node that is one account, whose own keys the file also holds. It holds
 * when a line of `~/.ssh/authorized_keys`, trimmed, is the key. Apply backs the file up and adds the
 * key as a line of its own after the others, keeping every other line and the file's mode; a
 * missing `~/.ssh` is made at mode 0700 and a missing file at mode 0600. A link, or anything but a
 * folder and a file, at either path is a shape it does not know.
 *
 * The Hub's own account under the server pattern holds its keys whole instead, with
 * `access.authorized-keys`.
 */
export const accessAuthorizedKey: Formula<AuthorizedKeyInputs, AuthorizedKeyFound> = {
  name: 'access.authorized-key',
  version: 1,
  privilege: 'ssh-access',
  inputs: keyInputs,
  subject: () => filePath,
  describe: () => `authorize the Hub's key in ${filePath}`,
  async probe(ctx, inputs) {
    const folder = await ctx.executor.stat(resolvePath(ctx.executor, folderPath));
    if (folder === null) {
      return { known: true, found: { folder: false, file: null } };
    }
    if (folder.type !== 'directory') {
      return notA('directory', folderPath, folder);
    }
    const path = resolvePath(ctx.executor, filePath);
    const file = await ctx.executor.stat(path);
    if (file === null) {
      return { known: true, found: { folder: true, file: null } };
    }
    if (file.type !== 'file') {
      return notA('file', filePath, file);
    }
    const bytes = (await ctx.executor.readFile(path)) ?? new Uint8Array();
    const text = new TextDecoder().decode(bytes);
    const holds = text.split('\n').some((line) => line.trim() === inputs.key.trim());
    return { known: true, found: { folder: true, file: { text, mode: file.mode & 0o777, holds } } };
  },
  check: (_inputs, found) => found.file?.holds === true,
  async apply(ctx, inputs, found) {
    const folder = resolvePath(ctx.executor, folderPath);
    const path = resolvePath(ctx.executor, filePath);
    if (!found.folder) {
      await mustRun(ctx.executor, 'mkdir', ['-m', '700', folder]);
    }
    const backup = await ctx.backup(path);
    const before = found.file?.text ?? '';
    const separator = before === '' || before.endsWith('\n') ? '' : '\n';
    await ctx.executor.writeFile(
      path,
      `${before}${separator}${inputs.key}\n`,
      found.file?.mode ?? 0o600,
    );
    return {
      ok: true,
      detail: `added the Hub's key${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
