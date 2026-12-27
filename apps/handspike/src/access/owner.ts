import { escapeControlCharacters, style } from '@loomcli/core';

import { own } from './plan.js';
import type { Observed } from './plan.js';
import type { Difference, Held, Owner } from './record.js';

/** The machine and the accounts as this command found them. */
export type Found = { hostKey: string; observed: Readonly<Record<string, Observed>> };

const holders = (held: Held) =>
  Object.entries(held)
    .filter(([, keys]) => Object.keys(keys).length > 0)
    .map(([account]) => account)
    .toSorted();

/** Whom the keys on record belong to now. A blocked account keeps what was saved for it. */
export function ownerOf(held: Held, { hostKey, observed }: Found, saved: Owner): Owner {
  const accounts = holders(held);
  const entries = accounts.flatMap((account) => {
    const seen = own(observed, account);
    const known =
      seen && !('blocked' in seen)
        ? { home: seen.home, uid: seen.uid }
        : own(saved.accounts, account);
    return known ? [[account, known] as const] : [];
  });
  return { accounts: Object.fromEntries(entries), hostKey: accounts.length ? hostKey : null };
}

/** Where the machine and its readable accounts are not the ones that the keys on record belong to. */
export function differencesOf(held: Held, saved: Owner, { hostKey, observed }: Found) {
  const accounts = holders(held);
  if (!accounts.length) {
    return [];
  }
  const compared: Difference[] = [
    { account: null, found: hostKey, recorded: saved.hostKey, value: 'host key' },
  ];
  for (const account of accounts) {
    const seen = own(observed, account);
    if (seen && !('blocked' in seen)) {
      const known = own(saved.accounts, account);
      const uid = known ? String(known.uid) : null;
      compared.push(
        { account, found: String(seen.uid), recorded: uid, value: 'user ID' },
        { account, found: seen.home, recorded: known?.home ?? null, value: 'home directory' },
      );
    }
  }
  return compared.filter(({ found, recorded }) => found !== recorded);
}

const otherMachine = (differences: readonly Difference[]) =>
  differences.some(({ account }) => account === null);

/** The keys that stay on record when the operator says that what differs is new. */
export function afterReset(held: Held, differences: readonly Difference[]): Held {
  const affected = new Set(differences.map(({ account }) => account));
  return otherMachine(differences)
    ? {}
    : Object.fromEntries(Object.entries(held).filter(([account]) => !affected.has(account)));
}

// A home directory comes from the Node, as the bytes of its name.
const shown = (value: string) =>
  style.escape(escapeControlCharacters(Buffer.from(value, 'latin1').toString()));

/** Names what differs and how to answer. `unused` says that an answer was given for something else. */
export function questionFor(node: string, differences: readonly Difference[], unused: boolean) {
  const lines = differences.map(({ account, found, recorded, value }) => {
    const what = account === null ? value : `${value} of ${account}`;
    return `- ${what}: ${recorded === null ? 'none' : shown(recorded)} on record, ${shown(found)} found`;
  });
  const accounts = [...new Set(differences.map(({ account }) => account))].join(', ');
  return [
    `The keys on record for ${node} may belong to another machine or account, so there is no plan. The keys on record and the Node did not change.`,
    ...(unused
      ? ['Your answer was not used, because these are not the differences last reported.']
      : []),
    ...lines,
    'Compare these with what you know of the machine, then plan again with one answer for all of them:',
    '--record keep: everything listed is the same machine and account as before. The keys stay on record, and those of withdrawn devices are offered for removal.',
    `--record reset: anything listed is new. The keys of ${otherMachine(differences) ? 'every account' : accounts} leave the record, and none of them is offered for removal.`,
  ].join('\n');
}
