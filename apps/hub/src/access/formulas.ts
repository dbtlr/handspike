import { isDeepStrictEqual } from 'node:util';

import { sha256 } from '@handspike/engine/capture/files.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import type { Executor, FileInfo } from '@handspike/engine/executor/executor.js';
import { removedAside } from '@handspike/engine/executor/guarded.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { accessAccount } from '@handspike/engine/formulas/adoption/account.js';
import type { AccountFound } from '@handspike/engine/formulas/adoption/account.js';
import { accountName, systemName } from '@handspike/engine/formulas/adoption/shared.js';
import type { SystemName } from '@handspike/engine/formulas/adoption/shared.js';
import { z } from 'zod';

import { AccessHoldError } from './administrator.js';
import { maxKeyFileBytes } from './keys.js';

const folder = '~/.ssh';
const path = '~/.ssh/authorized_keys';

const observedSchema = z.strictObject({
  file: z.strictObject({ mode: z.number(), sha256: z.string() }).nullable(),
  folder: z.number().nullable(),
});
const inputs = z.strictObject({
  account: accountName,
  before: observedSchema,
  content: z.string(),
  system: systemName,
});

async function checkedEntry(
  executor: Executor,
  account: string,
  system: SystemName,
  name: string,
  type: FileInfo['type'],
) {
  const resolved = resolvePath(executor, name);
  const info = await executor.stat(resolved);
  if (!info) {
    return null;
  }
  const args = system === 'linux' ? ['-c', '%U', resolved] : ['-f', '%Su', resolved];
  const owner = await executor.run('/usr/bin/stat', args);
  if (
    info.type !== type ||
    (info.mode & 0o022) !== 0 ||
    owner?.code !== 0 ||
    owner.stdout.trim() !== account
  ) {
    throw new AccessHoldError(
      `Check ${name}. It must be a ${type} owned by ${account} with no group or other write access.`,
    );
  }
  if (system === 'macos') {
    const listed = await executor.run('/bin/ls', ['-lde', resolved]);
    if (listed?.code !== 0 || /^\s*\d+: /mu.test(listed.stdout)) {
      throw new AccessHoldError(`Review the local access control list on ${name} before retrying.`);
    }
  }
  return info;
}

/** Read as the additional account. The contents never enter the run record or plan output. */
export async function readAuthorizedKeys(executor: Executor, account: string, system: SystemName) {
  const dir = await checkedEntry(executor, account, system, folder, 'directory');
  if (dir && (await executor.stat(resolvePath(executor, '~/.ssh/authorized_keys2')))) {
    throw new AccessHoldError(
      'Review authorized_keys2 with the operator before managing this account’s SSH keys.',
    );
  }
  const file = resolvePath(executor, path);
  const info = dir && (await checkedEntry(executor, account, system, path, 'file'));
  if (!info) {
    // The next change at the path would put such a file back, and authorize its keys again after a
    // revocation had found none.
    const aside = dir && (await removedAside(executor, file));
    if (aside) {
      throw new AccessHoldError(
        `authorized_keys is missing because an interrupted removal left it at ${aside}. Move it back or delete it, then plan again.`,
      );
    }
    return { before: { file: null, folder: dir?.mode ?? null }, text: '' };
  }
  const bytes = await executor.readFile(file, { maxBytes: maxKeyFileBytes }).catch(() => {
    throw new AccessHoldError('Check that authorized_keys is readable and no larger than 1 MiB.');
  });
  if (!bytes) {
    throw new AccessHoldError('The key file changed during inspection. Plan again.');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AccessHoldError('Check that authorized_keys contains valid UTF-8.');
  }
  return {
    before: { file: { mode: info.mode, sha256: sha256(bytes) }, folder: dir?.mode ?? null },
    text,
  };
}

const deviceKeys: Formula<z.infer<typeof inputs>, z.infer<typeof observedSchema>> = {
  async apply(ctx, { before, content }, found) {
    if (!isDeepStrictEqual(before, found)) {
      return { detail: 'The key file changed. Review a fresh plan.', ok: false };
    }
    if (before.folder === null) {
      const made = await ctx.executor.run('/bin/mkdir', [
        '-m',
        '700',
        resolvePath(ctx.executor, folder),
      ]);
      if (made?.code !== 0) {
        return {
          detail: 'Could not create a private .ssh directory. Check the account and plan again.',
          ok: false,
        };
      }
    }
    const backup = await ctx.changeWithBackup(path, before.file, {
      content,
      mode: before.file?.mode ?? 0o600,
    });
    return {
      detail: backup ? `Updated authorized_keys. Backup in ${backup}.` : 'Created authorized_keys.',
      ok: true,
    };
  },
  check: ({ content }, found) => found.file?.sha256 === sha256(content),
  describe: ({ account }) => `update the approved SSH device keys of ${account}`,
  drift: 'none',
  inputs,
  name: 'access.device-keys',
  privilege: 'ssh-access',
  async probe({ executor }, { account, system }) {
    const { before } = await readAuthorizedKeys(executor, account, system);
    return { found: before, known: true };
  },
  redact: (given) => ({ ...given, content: '' }),
  subject: ({ account }) => account,
  version: 1,
};

// Adoption also repairs an existing account. This operation may only make a missing one.
// A record that appeared between approval and the formula’s probe must stop both changes.
const creation = z.strictObject({
  account: accountName,
  addToRemoteLogin: z.boolean(),
  system: systemName,
});
const createAccount: Formula<z.infer<typeof creation>, AccountFound> = {
  async apply(ctx, given, found) {
    const made = await accessAccount.apply(ctx, given, found);
    return { ...made, written: new Map([[0, true]]) };
  },
  check: (given, found, home) => accessAccount.check(given, found, home),
  describe: (given) => accessAccount.describe(given),
  inputs: creation,
  name: 'access.create',
  privilege: 'ssh-access',
  async probe(ctx, given) {
    const observed = await accessAccount.probe(ctx, given);
    if (!ctx.written && observed.known && observed.found.exists) {
      return { findings: {}, known: false, reason: 'The account appeared. Review a fresh plan.' };
    }
    if (
      !ctx.written &&
      observed.known &&
      given.addToRemoteLogin !== (observed.found.accessGroup === 'not-member')
    ) {
      return {
        findings: {},
        known: false,
        reason: 'Remote Login policy changed. Review a fresh plan.',
      };
    }
    return observed;
  },
  subject: (given) => accessAccount.subject(given),
  version: 1,
};

export const accessFormulas = new Map<string, Formula>([
  [createAccount.name, createAccount],
  [deviceKeys.name, deviceKeys],
]);
