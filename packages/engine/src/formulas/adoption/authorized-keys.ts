import { z } from 'zod';

import { sha256 } from '../../capture/files.js';
import { resolvePath } from '../../executor/executor.js';
import type { FileInfo } from '../../executor/executor.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { mustRun } from './shared.js';

const keysInputs = z.strictObject({
  /** The public key lines the file holds, in order: each one line, with no line break. */
  keys: z
    .array(
      z
        .string()
        .min(1)
        .regex(/^[^\r\n]*$/),
    )
    .min(1),
});

export type AuthorizedKeysInputs = z.infer<typeof keysInputs>;

/** What is at `~/.ssh` and its `authorized_keys`: nothing, or a folder and a file with their modes. */
export type AuthorizedKeysFound = {
  folder: { mode: number } | null;
  file: { sha256: string; mode: number } | null;
};

const folderPath = '~/.ssh';
const filePath = '~/.ssh/authorized_keys';

/** The file's whole content: the keys, one per line, with a final line break. */
const contentOf = (inputs: AuthorizedKeysInputs): string => `${inputs.keys.join('\n')}\n`;

/** An unknown shape for anything at `path` that is not `type`, a link included. */
function notA(type: FileInfo['type'], path: string, info: FileInfo): Probed<never> {
  return {
    known: false,
    reason: `a ${info.type} is at ${path}, not a ${type === 'directory' ? 'folder' : type}`,
    findings: { path, type: info.type, linkTarget: info.linkTarget },
  };
}

/**
 * The authorized keys of the account the executor acts as, owned whole: `~/.ssh` a
 * folder at mode 0700, and `~/.ssh/authorized_keys` a file at mode 0600 holding exactly the keys.
 * The Hub carries it out as its own account, so `~` is that account's home and what it writes is
 * its own. A file that changed since the probe fails the step and stays. A link, or anything but a
 * folder and a file, at either path is a shape it does not know.
 * The formula names no account: the Hub picks the account each operation acts as.
 */
export const accessAuthorizedKeys: Formula<AuthorizedKeysInputs, AuthorizedKeysFound> = {
  name: 'access.authorized-keys',
  version: 1,
  privilege: 'ssh-access',
  inputs: keysInputs,
  subject: () => filePath,
  describe: (inputs) =>
    `authorize ${inputs.keys.length} key${inputs.keys.length === 1 ? '' : 's'} in ${filePath}`,
  async probe(ctx) {
    const folder = await ctx.executor.stat(resolvePath(ctx.executor, folderPath));
    if (folder === null) {
      return { known: true, found: { folder: null, file: null } };
    }
    if (folder.type !== 'directory') {
      return notA('directory', folderPath, folder);
    }
    const path = resolvePath(ctx.executor, filePath);
    const file = await ctx.executor.stat(path);
    if (file === null) {
      return { known: true, found: { folder: { mode: folder.mode & 0o777 }, file: null } };
    }
    if (file.type !== 'file') {
      return notA('file', filePath, file);
    }
    const bytes = await ctx.executor.readFile(path);
    return {
      known: true,
      found: {
        folder: { mode: folder.mode & 0o777 },
        file: bytes === null ? null : { sha256: sha256(bytes), mode: file.mode },
      },
    };
  },
  check: (inputs, found) =>
    found.folder?.mode === 0o700 &&
    found.file?.mode === 0o600 &&
    found.file.sha256 === sha256(contentOf(inputs)),
  async apply(ctx, inputs, found) {
    const folder = resolvePath(ctx.executor, folderPath);
    const path = resolvePath(ctx.executor, filePath);
    if (found.folder === null) {
      await mustRun(ctx.executor, 'mkdir', ['-m', '700', folder]);
    }
    await mustRun(ctx.executor, 'chmod', ['700', folder]);
    const backup = await ctx.changeWithBackup(path, found.file, {
      content: contentOf(inputs),
      mode: 0o600,
    });
    return {
      ok: true,
      detail: `wrote ${inputs.keys.length} keys${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
