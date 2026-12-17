import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';

import { adoptionLockFolder, machineLockName } from '../adoption/adopt.js';
import { networkBlock } from '../database/network-hold.js';
import {
  HostKeyRefusedError,
  LoginRefusedError,
  SudoRefusedError,
  UnsupportedTargetError,
} from '../ssh/errors.js';
import { AccessHoldError, withAdministrator } from './administrator.js';
import { applyAccess } from './apply.js';
import { planAccess } from './plan.js';
import type { AccessContext, PreparedAccess } from './plan.js';
import type { AccessRecipe, AccessSsh } from './recipe.js';

type Approval = { digests: readonly string[]; lastKey: boolean };
type Server = AccessRecipe['servers'][number];
type ServerResult = {
  node: NodeIdentity;
  status: 'planned' | 'held' | 'confirmed' | 'unconfirmed';
  detail: string;
  plan?: PreparedAccess['plan'];
  run?: string | null;
  revoked?: string[];
};

async function manageServer(
  context: AccessContext,
  recipe: AccessRecipe,
  { node, ssh }: Server,
  approval?: Approval,
): Promise<ServerResult> {
  const blocked = networkBlock(context.database, node);
  if (blocked) {
    throw new AccessHoldError(blocked);
  }
  if (!ssh) {
    throw new AccessHoldError(
      'No operator SSH route was supplied. Prepare access with the operator’s tools.',
    );
  }
  const folder = adoptionLockFolder(context.database.filename);
  await mkdir(folder, { mode: 0o700, recursive: true });
  const lock = takeExclusiveLock(join(folder, `${node}.lock`));
  if (!lock) {
    throw new AccessHoldError(
      'Another SSH operation is running on this Node. Plan again when it ends.',
    );
  }
  let machine: ReturnType<typeof takeExclusiveLock>;
  try {
    machine = takeExclusiveLock(join(folder, machineLockName(ssh.address, ssh.port)));
    if (!machine) {
      throw new AccessHoldError(
        'Another SSH operation is running on this machine. Try again later.',
      );
    }
    return await withAdministrator<ServerResult>(context, node, ssh, async (admin) => {
      const prepared = await planAccess(context, admin, recipe, node, ssh);
      const { plan } = prepared;
      if (!approval) {
        return {
          detail: 'Review the plan before approving its digest.',
          node,
          plan,
          status: 'planned',
        };
      }
      const detail = await approvalHold(context, recipe, node, ssh, plan, approval);
      if (detail) {
        return { detail, node, plan, status: 'unconfirmed' };
      }
      const result = await applyAccess(context, admin, node, ssh, recipe.account, prepared);
      return {
        detail: result.detail,
        node,
        plan,
        revoked: result.confirmed
          ? plan.requested.filter((key) => key.revoke).map((key) => key.device)
          : [],
        run: result.run,
        status: result.confirmed ? 'confirmed' : 'unconfirmed',
      };
    });
  } finally {
    machine?.release();
    lock.release();
  }
}

// Keep the connection that will make the change open. A separate master must independently
// reach the same account, see the reviewed plan, and be able to restore a key via sudo.
async function approvalHold(
  context: AccessContext,
  recipe: AccessRecipe,
  node: NodeIdentity,
  ssh: AccessSsh,
  plan: PreparedAccess['plan'],
  approval: Approval,
): Promise<string | undefined> {
  if (!approval.digests.includes(plan.digest)) {
    return 'The plan changed or lacks approval. Review and approve the new plan.';
  }
  if (!plan.lastKey) {
    return undefined;
  }
  if (!approval.lastKey) {
    return 'Review the last-key warning and explicitly supply --approve-last-key.';
  }
  try {
    return await withAdministrator(context, node, ssh, async (recovery) => {
      const checked = await planAccess(context, recovery, recipe, node, ssh);
      if (!checked.found || checked.plan.digest !== plan.digest) {
        return 'The account or key list changed during recovery verification. Plan again.';
      }
      const { executor } = checked.found;
      const writable = await executor.run('/bin/test', ['-w', resolvePath(executor, '~/.ssh')]);
      return writable?.code === 0
        ? undefined
        : 'Check recovery write access to .ssh, then plan again.';
    });
  } catch {
    return 'No key was removed. Check separate administrator recovery, sudo and write access to .ssh, then plan again.';
  }
}

function accessDiagnostic(error: unknown): string {
  if (error instanceof AccessHoldError) {
    return error.message;
  }
  if (error instanceof HostKeyRefusedError) {
    return 'SSH host key verification failed. Check the pinned identity through an independent route.';
  }
  if (error instanceof LoginRefusedError) {
    return 'The administrator SSH login failed. Verify the route and operator-provided identity.';
  }
  if (error instanceof SudoRefusedError) {
    return 'Check the administrator’s non-interactive sudo to root and the selected accounts. Leave setup to the operator.';
  }
  if (error instanceof UnsupportedTargetError) {
    return 'Provide the matching Agent build for this platform at the Hub version, then plan again.';
  }
  return 'Check SSH reachability, pinned host keys, administrator sudo and the Hub builds. Plan again.';
}

export async function manageAccess(
  context: AccessContext,
  recipe: AccessRecipe,
  approval?: Approval,
) {
  const servers: ServerResult[] = [];
  for (const server of recipe.servers) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one attended server at a time.
      servers.push(await manageServer(context, recipe, server, approval));
    } catch (error) {
      servers.push({
        detail: accessDiagnostic(error),
        node: server.node,
        status: approval ? 'unconfirmed' : 'held',
      });
    }
  }
  return { account: recipe.account, mode: recipe.mode, servers };
}
