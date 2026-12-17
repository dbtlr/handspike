import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { formulaPass } from '@handspike/engine/formula/run.js';
import { accessAccount } from '@handspike/engine/formulas/adoption/account.js';
import type { Host } from '@loomcli/core';

import { accessRoute } from '../database/access-routes.js';
import { readInventory } from '../database/inventory.js';
import { AccessHoldError, accountUid } from './administrator.js';
import type { Administrator, AdministratorContext } from './administrator.js';
import { readAuthorizedKeys } from './formulas.js';
import { fingerprints, identityFingerprint, keyChanges } from './keys.js';
import type { AccessRecipe, AccessSsh } from './recipe.js';

export type AccessContext = AdministratorContext & { host: Pick<Host, 'spawn'>; now: () => string };

export async function inspectAccount(admin: Administrator, account: string) {
  const { root, system } = admin;
  const { formulaCtx } = formulaPass({ backupDir: root.home, executor: root });
  const observed = await accessAccount.probe(formulaCtx, { account, system });
  if (!observed.known) {
    throw new AccessHoldError(
      `Check the directory entry, home and ownership of ${account} before planning again.`,
    );
  }
  const { found } = observed;
  if (!found.exists) {
    return { addToRemoteLogin: found.accessGroup === 'not-member', found: undefined };
  }
  if (!found.folder || (found.folder.mode & 0o022) !== 0 || found.accessGroup === 'not-member') {
    throw new AccessHoldError(
      `Prepare a safe home and allow SSH login for ${account} under local policy. Plan again.`,
    );
  }
  const executor = await admin.connection.executor({ account });
  const uid = await accountUid(executor, account);
  if (
    uid === admin.administratorUid ||
    uid === admin.managedUid ||
    (await root.physicalPath(found.home)) !== (await executor.physicalPath(executor.home))
  ) {
    throw new AccessHoldError(`Check the separate user ID and home for ${account}.`);
  }
  const { before, text } = await readAuthorizedKeys(executor, account, system);
  return { addToRemoteLogin: false, found: { before, executor, home: found.home, text, uid } };
}

/** Only the plan leaves the Hub. The file text and pairing evidence stay inside this invocation. */
export async function planAccess(
  context: AccessContext,
  admin: Administrator,
  recipe: AccessRecipe,
  node: NodeIdentity,
  ssh: AccessSsh,
) {
  const { account, create, mode, keys } = recipe;
  const inventory = readInventory(context.database, node);
  if (inventory && inventory.inventory.account !== ssh.managed_account) {
    throw new AccessHoldError(
      'The managed account differs from the latest inventory. Refresh inventory and check the selected Node.',
    );
  }
  const { addToRemoteLogin, found } = await inspectAccount(admin, account);
  if (!found && !create) {
    throw new AccessHoldError(
      `${account} is missing. Have the operator prepare it or explicitly set create to true and plan again.`,
    );
  }
  const before = found?.before ?? { file: null, folder: null };
  const identity = await identityFingerprint(context.host, context.keyFile);
  const changes = await keyChanges(context.host, found?.text ?? '', keys, mode);
  if (changes.requested.some((key) => key.fingerprint === identity)) {
    throw new AccessHoldError('Use a separate SSH key for the administrator and each device.');
  }
  const { add, remove, lastKey, requested, content } = changes;
  const shown = {
    add,
    addToRemoteLogin,
    address: ssh.address,
    administrator: ssh.administrator,
    create: !found,
    grantRoute: !accessRoute(context.database, node),
    hostKeyFingerprints: await fingerprints(context.host, ssh.host_keys),
    identity,
    lastKey,
    managedAccount: ssh.managed_account,
    port: ssh.port,
    remove,
    requested,
    system: admin.system,
    warning: lastKey
      ? `WARNING: removing the last authorized key for ${account} may prevent SSH login. Verify independent administrator recovery and approve with --approve-last-key.`
      : null,
  };
  const digest = sha256(
    canonicalJson({
      account,
      administratorUid: admin.administratorUid,
      after: sha256(content),
      before,
      create,
      home: found?.home ?? null,
      keys,
      managedUid: admin.managedUid,
      mode,
      node,
      pairing: admin.hashes,
      shown,
      ssh,
      uid: found?.uid ?? null,
      version: context.version,
    }),
  );
  return { before, content, found, plan: { ...shown, digest } };
}

export type PreparedAccess = Awaited<ReturnType<typeof planAccess>>;
