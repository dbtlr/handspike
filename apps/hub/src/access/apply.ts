import { newRunIdentity } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

import { carryOutHubRun } from '../adoption/carry-out.js';
import type { HubRunStep } from '../adoption/carry-out.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { hubRunStore } from '../database/hub-runs.js';
import { networkBlock } from '../database/network-hold.js';
import { AccessHoldError, verifyAdministrator, withAdministrator } from './administrator.js';
import type { Administrator } from './administrator.js';
import { accessFormulas } from './formulas.js';
import { inspectAccount } from './plan.js';
import type { AccessContext, PreparedAccess } from './plan.js';
import type { AccessSsh } from './recipe.js';

/** The initiating connection remains open during each independent recovery check. */
export async function applyAccess(
  context: AccessContext,
  admin: Administrator,
  node: NodeIdentity,
  ssh: AccessSsh,
  account: string,
  prepared: PreparedAccess,
) {
  const { content, before, plan } = prepared;
  const { system } = admin;
  const { database, now } = context;
  const store = hubRunStore(database);
  const steps: HubRunStep[] = [];
  const meta = (formula: string, as: string) => ({
    account: as,
    attended: true,
    barrier: true,
    formula,
    formulaVersion: 1,
    login: 'hub' as const,
    operation: `${formula}:${account}`,
    requires: steps.map(({ meta: step }) => step.operation),
  });
  let principal = prepared.found;
  let recoveryFailure: string | undefined;
  const verifyContents = async (fresh: Administrator, expected: string) => {
    const { found: actual } = await inspectAccount(fresh, account);
    if (
      !actual ||
      actual.text !== expected ||
      (principal && (principal.uid !== actual.uid || principal.home !== actual.home))
    ) {
      throw new AccessHoldError(
        'The account or authorized_keys changed during verification. Inspect the account and plan again.',
      );
    }
    principal = actual;
    await admin.checkPairing();
  };
  const recovery = async (expected: string) => {
    try {
      await withAdministrator(context, node, ssh, async (fresh) => verifyContents(fresh, expected));
    } catch (error) {
      recoveryFailure =
        error instanceof AccessHoldError
          ? error.message
          : 'Verify administrator SSH, sudo and pairing through a separate route before retrying.';
      throw new AccessHoldError(recoveryFailure);
    }
  };

  if (plan.create) {
    steps.push({
      completed: async () => recovery(''),
      executor: async () => admin.root,
      inputs: async () => {
        await admin.checkPairing();
        return { account, addToRemoteLogin: plan.addToRemoteLogin, system };
      },
      meta: meta('access.create', 'root'),
    });
  }
  if (plan.add.length || plan.remove.length) {
    steps.push({
      completed: async () => recovery(content),
      executor: async () => {
        const { found: actual } = await inspectAccount(admin, account);
        if (
          !actual ||
          (principal && (actual.uid !== principal.uid || actual.home !== principal.home))
        ) {
          throw new AccessHoldError('The additional account changed. Review a fresh plan.');
        }
        return actual.executor;
      },
      inputs: async () => {
        await admin.checkPairing();
        return { account, before, content, system };
      },
      meta: meta('access.device-keys', account),
    });
  }
  await admin.checkPairing();
  const blocked = networkBlock(database, node);
  if (blocked) {
    throw new AccessHoldError(blocked);
  }
  recordAccessRoute(database, node, ssh);
  store.endStopped(node, now());
  if (steps.length === 0) {
    await verifyContents(admin, content);
    return { confirmed: true, detail: 'The approved key list already holds.', run: null };
  }
  const run = newRunIdentity();
  const record = await carryOutHubRun(
    {
      backupStamp: `access-${run}`,
      formulas: accessFormulas,
      now,
      secrets: () => [],
      store,
    },
    node,
    run,
    steps,
  );
  const failed = record.operations.find((each) => each.status !== 'completed');
  if (failed) {
    // A failed operation may already have changed access, for example a partially created account.
    if (!recoveryFailure) {
      try {
        await verifyAdministrator(context, node);
      } catch {
        recoveryFailure = 'Verify administrator SSH and sudo through an independent route.';
      }
    }
    return {
      confirmed: false,
      detail: `${failed.operation} may have taken effect${failed.detail ? `: ${failed.detail}` : ''}. ${recoveryFailure ?? 'Inspect the account and authorized_keys, then plan again.'}`,
      run,
    };
  }
  return {
    confirmed: true,
    detail: 'Verified the approved changes and fresh administrator SSH and sudo.',
    run,
  };
}
