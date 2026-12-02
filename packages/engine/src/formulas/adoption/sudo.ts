import { z } from 'zod';

import type { Executor } from '../../executor/executor.js';
import { readText } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';
import { childPath } from '../../executor/path.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { accountName, ownerOf, systemName } from './shared.js';
import type { SystemName } from './shared.js';

const sudoInputs = z.strictObject({ account: accountName, system: systemName });

export type SudoInputs = z.infer<typeof sudoInputs>;

/** The account's sudoers file: nothing, or its text, permission bits, and owner. */
export type SudoFound = { file: { content: string; mode: number; owner: string } | null };

/** `/etc` as each system names it: macOS keeps it under `/private`, where `/etc` links. */
const etcOf = (system: SystemName): string => (system === 'linux' ? '/etc' : '/private/etc');

const folderOf = (system: SystemName): string => childPath(etcOf(system), 'sudoers.d');

const fileOf = (inputs: SudoInputs): string => childPath(folderOf(inputs.system), inputs.account);

/**
 * The staged rule, beside the file. sudo skips every name in an included folder that holds a `.`,
 * so it never reads a staged rule that has not been checked yet.
 */
const stagingOf = (inputs: SudoInputs): string => `${fileOf(inputs)}.handspike-new`;

const ruleOf = (inputs: SudoInputs): string => `${inputs.account} ALL=(ALL:ALL) NOPASSWD: ALL\n`;

/** Whether the sudoers text has an `#includedir` or `@includedir` line naming `folder`. */
function includes(sudoers: string, folder: string): boolean {
  return sudoers
    .split('\n')
    .some((line) => /^\s*[#@]includedir\s+(\S+)\s*$/.exec(line)?.[1] === folder);
}

/**
 * An unknown shape unless the sudoers folder, unfollowed, is a folder root owns that neither its
 * group nor others can write; undefined when it is. A rule written into a folder anyone else can
 * change, or through a link, could be swapped or land elsewhere.
 */
async function trustedFolder(
  executor: Executor,
  system: SystemName,
  folder: string,
): Promise<Probed<never> | undefined> {
  const info = await executor.stat(folder);
  if (info === null || info.type !== 'directory') {
    return {
      known: false,
      reason: `${folder} is ${info === null ? 'missing' : `a ${info.type}`}, not a folder`,
      findings: { folder, type: info?.type ?? null, linkTarget: info?.linkTarget ?? null },
    };
  }
  const owner = await ownerOf(executor, system, folder);
  if (owner !== 'root' || (info.mode & 0o022) !== 0) {
    return {
      known: false,
      reason: `${folder} is owned by ${owner} at mode ${(info.mode & 0o777).toString(8)}, not root's alone to write`,
      findings: { folder, owner, mode: info.mode & 0o777 },
    };
  }
  return undefined;
}

/**
 * The account's sudo rule, which lets it run every command as root without a password, as the
 * Hub's account needs for its SSH executor (ADR-0033, ADR-0045): the file `<account>` in the
 * sudoers folder (`/etc/sudoers.d` on Linux, `/private/etc/sudoers.d` on macOS), owned by root at
 * mode 0440, holding exactly that rule. Carried out as root.
 *
 * It never edits the main sudoers file: one with no `#includedir` or `@includedir` line naming the
 * folder is a shape it does not know, and so is a folder that is a link, not a folder, not root's,
 * or writable by its group or others, and anything but a file at the rule's path. Apply
 * writes the rule to a staging file beside it, checks it with `visudo -c -f`, and only then moves
 * it into place; a rule visudo rejects is removed, and the operation fails with visudo's output.
 */
export const accessSudo: Formula<SudoInputs, SudoFound> = {
  name: 'access.sudo',
  version: 1,
  privilege: 'ssh-access',
  inputs: sudoInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `let ${inputs.account} run every command as root without a password`,
  async probe(ctx, inputs) {
    const main = childPath(etcOf(inputs.system), 'sudoers');
    const folder = folderOf(inputs.system);
    const sudoers = await readText(ctx.executor, main);
    if (sudoers === null || !includes(sudoers, folder)) {
      return {
        known: false,
        reason: `${main} does not include ${folder}, and handspike never edits ${main}`,
        findings: { sudoers: main, exists: sudoers !== null, folder },
      };
    }
    const trusted = await trustedFolder(ctx.executor, inputs.system, folder);
    if (trusted !== undefined) {
      return trusted;
    }
    const path = fileOf(inputs);
    const info = await ctx.executor.stat(path);
    if (info === null) {
      return { known: true, found: { file: null } };
    }
    if (info.type !== 'file') {
      return {
        known: false,
        reason: `a ${info.type} is at ${path}, not a file`,
        findings: { path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    const content = (await readText(ctx.executor, path)) ?? '';
    const owner = await ownerOf(ctx.executor, inputs.system, path);
    return { known: true, found: { file: { content, mode: info.mode & 0o777, owner } } };
  },
  check: (inputs, found) =>
    found.file !== null &&
    found.file.content === ruleOf(inputs) &&
    found.file.mode === 0o440 &&
    found.file.owner === 'root',
  async apply(ctx, inputs) {
    const path = fileOf(inputs);
    const staging = stagingOf(inputs);
    await ctx.executor.writeFile(staging, ruleOf(inputs), 0o440);
    const checked = await ctx.executor.run('visudo', ['-c', '-f', staging]);
    if (checked === undefined || checked.code !== 0) {
      await ctx.executor.remove(staging);
      return {
        ok: false,
        detail:
          checked === undefined
            ? 'visudo is not installed to check the rule'
            : `visudo -c rejected the rule: ${errorLines(checked)}`,
      };
    }
    const backup = await ctx.backup(path);
    await ctx.executor.move(staging, path);
    return {
      ok: true,
      detail: `wrote ${path}, checked by visudo${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
