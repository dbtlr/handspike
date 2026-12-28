import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { Host, OnShutdown } from '@loomcli/core';

import { applySteps } from './apply.js';
import { AccessError, declare, readFleet } from './declaration.js';
import type { Declaration } from './declaration.js';
import { parsePublicKey } from './keys.js';
import { afterReset, differencesOf, ownerOf, questionFor } from './owner.js';
import { accountsOf, own, planAccounts } from './plan.js';
import type { Facts, Observed } from './plan.js';
import { openRecord } from './record.js';
import type { AccountPlan, Attempt, Forgotten, Held, Plan } from './record.js';
import { probeScript, readObserved, readProbe, readScript } from './remote.js';
import type { AccountFact } from './remote.js';
import { connect, HostKeyChangedError } from './ssh.js';
import type { Connection } from './ssh.js';

export type Request = {
  fleet: string;
  host: Pick<Host, 'env' | 'home' | 'spawn' | 'tmpdir' | 'uid' | 'wait'>;
  onShutdown: OnShutdown;
  password: string | null;
  signal: AbortSignal;
  state: string;
};

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const systems = { darwin: 'Darwin', linux: 'Linux' };
const blockedOf = (plans: readonly AccountPlan[]) =>
  plans.flatMap(({ account, blocked }) => (blocked === null ? [] : [{ account, reason: blocked }]));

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

/** Reads the Node and each account as they are now. */
async function survey(
  connection: Connection,
  {
    accounts,
    declared,
    node,
    signal,
  }: Pick<Request, 'signal'> & {
    accounts: readonly string[];
    declared: Declaration;
    node: string;
  },
) {
  const { connectAs } = declared;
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
  return observed;
}

/** Works out the steps from what was read, with a digest of everything they depend on. */
function assess(
  connection: Connection,
  { declared, held, observed: read }: Pick<Facts, 'declared' | 'held' | 'observed'>,
) {
  const known = [...connection.testable, ...Object.keys(own(held, declared.connectAs) ?? {})];
  const inUse = known.find((id) => parsePublicKey(id)?.fingerprint === connection.usedKey) ?? null;
  const accounts = new Set(accountsOf(declared, held));
  const observed = Object.fromEntries(Object.entries(read).filter(([name]) => accounts.has(name)));
  const facts: Facts = { declared, held, inUse, observed, testable: connection.testable };
  const plans = planAccounts(facts);
  return { basis: digest([declared, held, observed, plans]), facts, plans };
}

/** Warns about keys that left the record of an account that could not be read. */
function clearedWarnings({ account, blocked }: AccountPlan, before: Held, after: Held): string[] {
  const cleared = own(after, account) ? [] : Object.values(own(before, account) ?? {});
  if (blocked === null || !cleared.length) {
    return [];
  }
  const names = [...new Set(cleared.map(({ device }) => device))].toSorted().join(', ');
  return [
    `The keys of these devices left the record of ${account}, which could not be read: ${names}. They may still be in its key file, and are not offered for removal from there.`,
  ];
}

/** What the operator says about a machine or account that is not the one on record. */
export type Answer = 'keep' | 'reset';

export async function planAccess(
  request: Request,
  node: string,
  answer: Answer | null,
): Promise<Plan> {
  const record = openRecord(request.state);
  try {
    const declared = declare(readFleet(request.fleet), node);
    const saved = record.get(node);
    const { last } = saved;
    const { host, onShutdown, password, signal } = request;
    const accounts = accountsOf(declared, saved.held);
    const connection = await connect({
      accounts,
      declared,
      expected: null,
      host,
      node,
      onShutdown,
      password,
    });
    let observed: Facts['observed'];
    try {
      observed = await survey(connection, { accounts, declared, node, signal });
    } finally {
      await connection.close();
    }
    // Everything slow is over before anything is saved. A cancelled command therefore leaves the
    // record as it was, and a question is on record only when its message follows at once.
    signal.throwIfAborted();
    const found = { hostKey: connection.hostKey, observed };
    const differences = differencesOf(saved.held, saved.owner, found);
    if (differences.length) {
      const same = isDeepStrictEqual(differences, saved.asked);
      if (answer === null || !same) {
        record.set(node, { ...saved, asked: differences });
        throw new AccessError(questionFor(node, differences, answer !== null));
      }
    } else if (answer !== null) {
      if (saved.asked.length) {
        record.set(node, { ...saved, asked: [] });
      }
      throw new AccessError(
        `Nothing that could be read on ${node} differs from the record, so --record answers nothing. Plan again without it, which also shows any blocked account.`,
      );
    }
    const held = answer === 'reset' ? afterReset(saved.held, differences) : saved.held;
    const { basis, facts } = assess(connection, { declared, held, observed });
    // An account whose keys just left the record is shown once more, also when nothing else does.
    const plans = planAccounts({ ...facts, observed }, accounts);
    for (const entry of plans) {
      entry.warnings.push(...clearedWarnings(entry, saved.held, held));
    }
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
    // The answer takes effect here, together with the plan it led to.
    record.set(node, {
      asked: [],
      held,
      last,
      owner: ownerOf(held, found, saved.owner),
      pending,
    });
    return plan;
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
      record.set(node, { ...saved, last: attempt, pending: null });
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
    const { host, onShutdown, password, signal } = request;
    let connection: Connection;
    try {
      connection = await connect({
        // As for the plan, because the accounts decide which keys this machine can test.
        accounts: plan.accounts.map(({ account }) => account),
        declared,
        expected: plan.hostKey,
        host,
        node,
        onShutdown,
        password,
      });
    } catch (error) {
      if (error instanceof HostKeyChangedError) {
        return stale('The host key is not the one the plan was made with. Plan again.');
      }
      throw error;
    }
    try {
      const accounts = accountsOf(declared, held);
      const observed = await survey(connection, { accounts, declared, node, signal });
      const found = { hostKey: connection.hostKey, observed };
      if (differencesOf(held, saved.owner, found).length) {
        return stale('The machine or an account is not the one on record. Plan again.');
      }
      const current = assess(connection, { declared, held, observed });
      if (current.basis !== basis) {
        return stale('The record or the Node changed since the plan. Plan again.');
      }
      return await applySteps({
        blocked: blockedOf(current.plans),
        connection,
        facts: current.facts,
        node,
        planId,
        save: (keys, last) => {
          const owner = ownerOf(keys, found, saved.owner);
          record.set(node, { asked: [], held: keys, last, owner, pending: null });
        },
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

/** Clears what is on record for a Node, without a connection to it. */
export function forgetAccess(state: string, node: string): Forgotten {
  const record = openRecord(state);
  try {
    if (!record.has(node)) {
      throw new AccessError(`Nothing is on record for ${node}. Check --node and --state.`);
    }
    const { held } = record.get(node);
    const keys = Object.entries(held).flatMap(([account, entries]) =>
      Object.entries(entries).map(([id, { device, state: known }]) => ({
        account,
        device,
        fingerprint: parsePublicKey(id)?.fingerprint ?? '',
        state: known,
      })),
    );
    record.remove(node);
    return { at: now(), keys, kind: 'forget', node };
  } finally {
    record.close();
  }
}
