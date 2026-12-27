import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Host } from '@loomcli/core';

import { applySteps } from './apply.js';
import { AccessError, declare } from './declaration.js';
import type { Declaration } from './declaration.js';
import { parsePublicKey } from './keys.js';
import { accountsOf, own, planAccounts } from './plan.js';
import type { Facts, Observed } from './plan.js';
import { openRecord } from './record.js';
import type { AccountPlan, Attempt, Held, Plan } from './record.js';
import { probeScript, readObserved, readProbe, readScript } from './remote.js';
import type { AccountFact } from './remote.js';
import { connect, HostKeyChangedError } from './ssh.js';
import type { Connection } from './ssh.js';

export type Request = {
  fleet: string;
  host: Pick<Host, 'env' | 'home' | 'spawn' | 'tmpdir' | 'uid' | 'wait'>;
  password: string | null;
  signal: AbortSignal;
  state: string;
};

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const systems = { darwin: 'Darwin', linux: 'Linux' };
const blockedOf = (plans: readonly AccountPlan[]) =>
  plans.flatMap(({ account, blocked }) => (blocked === null ? [] : [{ account, reason: blocked }]));

function readFleet(fleet: string): unknown {
  try {
    return JSON.parse(readFileSync(join(fleet, 'fleet.json'), 'utf8'));
  } catch {
    throw new AccessError('Cannot read fleet.json. Check --fleet and the syntax of the file.');
  }
}

async function observe(
  connection: Connection,
  account: string,
  fact: AccountFact | undefined,
): Promise<Observed> {
  if (!fact || fact.uid === null) {
    return { blocked: 'The account does not exist.' };
  }
  if (fact.uid === 0) {
    return { blocked: 'The account is root under another name.' };
  }
  const session = await connection.run(account, readScript);
  if (session.kind === 'refused') {
    return { blocked: session.reason };
  }
  const seen = session.kind === 'done' ? readObserved(session.out) : undefined;
  if (!seen) {
    throw new AccessError(`Could not finish reading the keys of ${account}. Try again.`);
  }
  return 'blocked' in seen ? seen : { ...seen, remoteLogin: fact.remoteLogin };
}

/** Works out the plan from the Node as it is now, with a digest of everything it depends on. */
async function survey(
  connection: Connection,
  {
    declared,
    held,
    node,
    signal,
  }: Pick<Facts, 'declared' | 'held'> & Pick<Request, 'signal'> & { node: string },
) {
  const { connectAs } = declared;
  const accounts = accountsOf(declared, held);
  const session = await connection.run(connectAs, probeScript(accounts));
  const probe = session.kind === 'done' ? readProbe(session.out) : null;
  if (!probe?.complete) {
    throw new AccessError(`The starting login on ${node} cannot run commands. Check its shell.`);
  }
  if (probe.login !== connectAs || probe.uid === '0') {
    throw new AccessError(`The login on ${node} is not ${connectAs}, or it is root.`);
  }
  if (probe.system !== systems[declared.os]) {
    throw new AccessError(`The system on ${node} is not the os in fleet.json. Check the address.`);
  }
  const observed: Record<string, Observed> = {};
  for (const account of accounts) {
    // Nothing has changed yet, so a cancelled command can end here.
    signal.throwIfAborted();
    // One at a time, so that a refused password is never sent again.
    // eslint-disable-next-line no-await-in-loop
    observed[account] = await observe(connection, account, probe.accounts.get(account));
  }
  const known = [...connection.testable, ...Object.keys(own(held, connectAs) ?? {})];
  const inUse = known.find((id) => parsePublicKey(id)?.fingerprint === connection.usedKey) ?? null;
  const facts: Facts = { declared, held, inUse, observed, testable: connection.testable };
  const plans = planAccounts(facts);
  const basis = digest([declared, held, observed, plans]);
  return { basis, facts, plans };
}

export async function planAccess(request: Request, node: string): Promise<Plan> {
  const record = openRecord(request.state);
  try {
    const declared = declare(readFleet(request.fleet), node);
    const { held, last } = record.get(node);
    const { host, password, signal } = request;
    const accounts = accountsOf(declared, held);
    const connection = await connect({ accounts, declared, expected: null, host, node, password });
    try {
      const { basis, plans } = await survey(connection, { declared, held, node, signal });
      const busy = plans.some(({ steps }) => steps.some(({ action }) => action !== null));
      const plan: Plan = {
        accounts: plans,
        address: declared.address,
        at: now(),
        connectAs: declared.connectAs,
        default: declared.default,
        hostKey: connection.hostKey,
        kind: 'plan',
        last,
        node,
        planId: busy ? crypto.randomUUID() : null,
      };
      // The comment of a key that is not ours can name a person. Show it, and never keep it.
      const kept = plans.map(({ account, blocked, steps, unmanaged, warnings }) => ({
        account,
        blocked,
        steps,
        unmanaged: unmanaged.map(({ fingerprint, type }) => ({ comment: '', fingerprint, type })),
        warnings,
      }));
      const pending = {
        basis,
        declared: digest(declared),
        plan: { ...plan, accounts: kept, last: null },
      };
      record.set(node, { held, last, pending });
      return plan;
    } finally {
      await connection.close();
    }
  } finally {
    record.close();
  }
}

export async function applyAccess(request: Request, planId: string): Promise<Attempt> {
  const record = openRecord(request.state);
  try {
    const node = record.find(planId);
    const saved = node === undefined ? undefined : record.get(node);
    if (node === undefined || !saved?.pending) {
      throw new AccessError('This plan is unknown, used or replaced. Make a new plan.');
    }
    const { held, pending } = saved;
    const { basis, plan } = pending;
    const save = (keys: Held, last: Attempt) => {
      record.set(node, { held: keys, last, pending: null });
    };
    const stale = (reason: string): Attempt => {
      const attempt: Attempt = {
        at: now(),
        blocked: blockedOf(plan.accounts),
        kind: 'apply',
        node,
        outcome: 'stale',
        planId,
        reason,
        steps: plan.accounts.flatMap(({ steps }) =>
          steps.map((step) => ({ ...step, login: null, outcome: 'unattempted' as const })),
        ),
      };
      save(held, attempt);
      return attempt;
    };
    const raw = readFleet(request.fleet);
    let declared: Declaration;
    try {
      declared = declare(raw, node);
    } catch (error) {
      return stale(
        `${error instanceof AccessError ? error.message : 'Fix fleet.json.'} Then plan again.`,
      );
    }
    if (digest(declared) !== pending.declared) {
      return stale('The declaration changed since the plan. Plan again.');
    }
    const { host, password, signal } = request;
    const accounts = accountsOf(declared, held);
    let connection: Connection;
    try {
      connection = await connect({
        accounts,
        declared,
        expected: plan.hostKey,
        host,
        node,
        password,
      });
    } catch (error) {
      if (error instanceof HostKeyChangedError) {
        return stale('The host key is not the one the plan was made with. Plan again.');
      }
      throw error;
    }
    try {
      const current = await survey(connection, { declared, held, node, signal });
      if (current.basis !== basis) {
        return stale('The record or the Node changed since the plan. Plan again.');
      }
      return await applySteps({
        blocked: blockedOf(current.plans),
        connection,
        facts: current.facts,
        node,
        planId,
        save,
        signal,
        wait: async (ms) => {
          await host.wait?.(ms);
        },
      });
    } finally {
      await connection.close();
    }
  } finally {
    record.close();
  }
}
