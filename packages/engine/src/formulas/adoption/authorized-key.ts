import { z } from 'zod';

import { sha256 } from '../../capture/files.js';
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
  file: { text: string; sha256: string; mode: number; holds: boolean } | null;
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
 * One key among the authorized keys of the account the executor acts as: the line
 * the Hub logs in with on a Node that is one account, whose own keys the file also holds. It holds
 * when a line of `~/.ssh/authorized_keys`, trimmed, is the key. Apply backs the file up and adds the
 * key as a line of its own after the others, keeping every other byte and the file's mode; a
 * missing `~/.ssh` is made at mode 0700 and a missing file at mode 0600. A file that changed since
 * the probe, as when a person adds a key, fails the step and stays. A link, anything but a folder
 * and a file at either path, or a file that is not UTF-8 is a shape it does not know.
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
    const bytes = await ctx.executor.readFile(path);
    if (bytes === null) {
      return { known: true, found: { folder: true, file: null } };
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return {
        known: false,
        reason: `${filePath} is not valid UTF-8, so adding a key could change its other lines`,
        findings: { path: filePath },
      };
    }
    const holds = text.split('\n').some((line) => line.trim() === inputs.key.trim());
    return {
      known: true,
      found: { folder: true, file: { text, sha256: sha256(bytes), mode: file.mode, holds } },
    };
  },
  check: (_inputs, found) => found.file?.holds === true,
  async apply(ctx, inputs, found) {
    const folder = resolvePath(ctx.executor, folderPath);
    const path = resolvePath(ctx.executor, filePath);
    if (!found.folder) {
      await mustRun(ctx.executor, 'mkdir', ['-m', '700', folder]);
    }
    const { file } = found;
    const before = file?.text ?? '';
    const separator = before === '' || before.endsWith('\n') ? '' : '\n';
    const backup = await ctx.changeWithBackup(
      path,
      file && { sha256: file.sha256, mode: file.mode },
      {
        content: `${before}${separator}${inputs.key}\n`,
        mode: file?.mode ?? 0o600,
      },
    );
    return {
      ok: true,
      detail: `added the Hub's key${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
