import { expect } from 'vite-plus/test';

import type { Attempt, Forgotten, Plan } from './record.js';

type Result = { code: number; stderr: string; stdout: string };
type Operator = {
  apply: (from: Plan) => Promise<Attempt>;
  declare: (accounts: Record<string, string[]>) => void;
  devices: Record<string, string>;
  forget: () => Promise<{ forgotten: Forgotten; stderr: string }>;
  logsIn: (device: string, account: string) => Promise<boolean>;
  /** Plans with an answer to the last stopped plan. */
  planAs: (record: 'keep' | 'reset') => Promise<Plan>;
  root: (script: string) => Promise<string>;
  /** Plans and gives the message of the failure, trying again while connections are dropped. */
  stopped: (repeat?: (attemptOnce: () => Promise<Result>) => Promise<Result>) => Promise<string>;
  /** Trusts more host keys of the Node, each the contents of a public key file. */
  trust: (keys: string) => void;
};
/** The commands that make or remove an account on this Node. */
type Accounts = {
  homes: string;
  recreate: (name: string, uid: number) => string;
  user: string;
};

const actionsOf = (from: Plan, name: string) =>
  from.accounts
    .find(({ account }) => account === name)
    ?.steps.map(({ action, device }) => `${device} ${action ?? 'none'}`);

/**
 * Replaces one account and then the host keys of a real Node. It expects the laptop on db alone and
 * the hub key on every other account, and leaves the hub key where it was.
 */
export async function proveRecord(node: Operator, { homes, recreate, user }: Accounts) {
  const { hub = '', laptop = '' } = node.devices;
  const others = { [user]: ['hub'], web: ['hub'] };

  // Someone else made the account again under its old name, and gave the same device its key.
  await node.root(recreate('db', 2345));
  await node.root(
    `cd ${homes}/db && mkdir -p .ssh && chmod 700 .ssh && echo "${laptop}" > .ssh/authorized_keys && chmod 600 .ssh/authorized_keys && chown -R db .ssh`,
  );
  node.declare({ db: [], dev: ['hub', 'laptop'], ...others });
  const recreated = await node.stopped();
  expect(recreated).toMatch(/user ID of db: \d+ on record, 2345 found/u);
  expect(recreated).not.toMatch(/host key:|of dev|of web/u);
  const reset = await node.planAs('reset');
  expect(actionsOf(reset, 'db')).toEqual([]);
  expect(reset.accounts.find(({ account }) => account === 'db')?.unmanaged).toHaveLength(1);
  expect(actionsOf(reset, 'web')).toEqual(['hub none']);
  expect((await node.apply(reset)).outcome).toBe('verified');
  expect([await node.logsIn('laptop', 'db'), await node.logsIn('laptop', 'dev')]).toEqual([
    true,
    true,
  ]);

  // The same machine with new host keys, which the operator checked and trusts.
  node.trust(
    await node.root(
      'rm /etc/ssh/ssh_host_*; ssh-keygen -A >/dev/null 2>&1; cat /etc/ssh/ssh_host_*_key.pub; if command -v systemctl >/dev/null; then systemctl reload ssh; fi',
    ),
  );
  node.declare({ db: [], dev: ['hub'], ...others });
  const renewed = await node.stopped();
  expect(renewed).toMatch(/host key: SHA256:\S+ on record, SHA256:\S+ found/u);
  expect(renewed).not.toMatch(/user ID|home directory/u);
  const kept = await node.planAs('keep');
  expect(actionsOf(kept, 'dev')).toEqual(['hub none', 'laptop remove']);
  expect((await node.apply(kept)).outcome).toBe('verified');
  expect(await node.logsIn('laptop', 'dev')).toBe(false);
  expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).toContain(hub.split(' ')[1]);
}

/** Turns a real Node off for good and forgets it. */
export async function proveForget(node: Operator, user: string) {
  await node.root('(sleep 1; shutdown -h now) >/dev/null 2>&1 </dev/null &');
  await Bun.sleep(5000);
  expect(await node.stopped((once) => once())).toContain('Cannot open an SSH connection');
  const { forgotten, stderr } = await node.forget();
  expect(stderr).toContain('Nothing changed on the machine');
  expect(stderr).toContain('still work');
  expect(forgotten.keys.map(({ account, device }) => `${account}/${device}`).toSorted()).toEqual(
    ['dev/hub', `${user}/hub`, 'web/hub'].toSorted(),
  );
}
