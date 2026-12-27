import type { Declaration } from './declaration.js';
import { loginKeys, parsePublicKey, readKeys } from './keys.js';
import type { AccountPlan, Held, Step } from './record.js';

/** What one account looks like on the Node. `file` holds the key file as latin1 text. */
export type Observed =
  | { blocked: string }
  | {
      file: string | null;
      home: string;
      /** The places that someone other than the account can write. */
      loose: ('home' | 'folder' | 'file')[];
      mode: string | null;
      remoteLogin: 'allowed' | 'denied' | 'unknown' | null;
      uid: number;
    };

/** Reads an entry by a name from outside, which may also be the name of a built-in property. */
export function own<T>(entries: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(entries, name) ? entries[name] : undefined;
}

export type Facts = {
  declared: Declaration;
  held: Held;
  /** The key that opened the connection. */
  inUse: string | null;
  observed: Record<string, Observed>;
  /** The keys this machine can log in with unattended. */
  testable: ReadonlySet<string>;
};

/** Every account the command must look at: those that approve devices and those with keys on record. */
export function accountsOf(declared: Declaration, held: Held): string[] {
  const recorded = Object.keys(held).filter((name) => Object.keys(held[name] ?? {}).length > 0);
  return [...new Set([...Object.keys(declared.accounts), ...recorded])].toSorted();
}

/** The keys an account would hold once `steps` are done. */
export function keysAfter(file: string | null, steps: readonly (Step & { id: string })[]) {
  const keys = loginKeys(file ?? '');
  for (const { action, id } of steps) {
    if (action === 'add') {
      keys.add(id);
    } else if (action === 'remove') {
      keys.delete(id);
    }
  }
  return keys;
}

/** The steps of one account, each with the id of its key. */
export function stepsOf(facts: Facts, account: string): (Step & { id: string })[] {
  const seen = own(facts.observed, account);
  if (!seen || 'blocked' in seen) {
    return [];
  }
  const approved = own(facts.declared.accounts, account) ?? {};
  const held = own(facts.held, account) ?? {};
  const present = loginKeys(seen.file ?? '');
  const make = (id: string, device: string, action: Step['action']) => ({
    account,
    action,
    device,
    fingerprint: parsePublicKey(id)?.fingerprint ?? '',
    id,
  });
  const wanted = Object.entries(approved).map(([id, device]) => {
    if (!present.has(id)) {
      return make(id, device, 'add');
    }
    return make(id, device, held[id]?.state === 'managed' ? null : 'manage');
  });
  const withdrawn = Object.entries(held)
    .filter(([id]) => !Object.hasOwn(approved, id))
    .map(([id, { device }]) => make(id, device, present.has(id) ? 'remove' : 'forget'));
  return [...wanted, ...withdrawn];
}

function removalWarnings(facts: Facts, account: string, file: string | null): string[] {
  const steps = stepsOf(facts, account);
  const removals = steps.filter(({ action }) => action === 'remove');
  if (!removals.length) {
    return [];
  }
  const warnings: string[] = [];
  const held = own(facts.held, account) ?? {};
  const added = new Set(steps.flatMap(({ action, id }) => (action === 'add' ? [id] : [])));
  const left = [...keysAfter(file, steps)];
  if (!left.length) {
    warnings.push(`This leaves ${account} with no keys.`);
  } else if (left.every((id) => !added.has(id) && held[id]?.login === 'refused')) {
    warnings.push(
      `This leaves ${account} only with keys that were refused at their last login test.`,
    );
  }
  for (const { device, id } of removals) {
    if (account === facts.declared.connectAs && id === facts.inUse) {
      warnings.push(`This removes the key of ${device} that this command is using to connect.`);
    }
    const replacement = steps.find(
      (step) =>
        step.device === device &&
        step.id !== id &&
        step.action !== 'remove' &&
        step.action !== 'forget',
    );
    if (!replacement) {
      continue;
    }
    const result = held[replacement.id]?.login;
    if (result === 'refused' || result === 'no-answer') {
      warnings.push(
        `This removes the old key of ${device}, and the new key of ${device} failed its last login test.`,
      );
    } else if (!facts.testable.has(replacement.id)) {
      warnings.push(
        `This removes the old key of ${device}, and its new key cannot be tested from this machine.`,
      );
    }
  }
  return warnings;
}

function stateWarnings(account: string, seen: Exclude<Observed, { blocked: string }>): string[] {
  const texts = {
    file: `Others can write the key file of ${account}, so SSH normally ignores it. The next write makes every key in it usable, including the unmanaged ones.`,
    folder: `Others can write the .ssh folder of ${account}, so SSH normally ignores its keys.`,
    home: `Others can write the home directory of ${account}, so SSH normally ignores its keys.`,
  };
  const warnings = seen.loose.map((place) => texts[place]);
  if (seen.remoteLogin === 'denied') {
    warnings.push(
      `Remote Login does not admit ${account}, so its logins are refused. Add it in the Sharing settings of the Mac.`,
    );
  } else if (seen.remoteLogin === 'unknown') {
    warnings.push(`Could not tell whether Remote Login admits ${account}.`);
  }
  return warnings;
}

export function planAccounts(
  facts: Facts,
  accounts = accountsOf(facts.declared, facts.held),
): AccountPlan[] {
  return accounts.map((account) => {
    const seen = own(facts.observed, account) ?? { blocked: 'The account was not checked.' };
    if ('blocked' in seen) {
      return { account, blocked: seen.blocked, steps: [], unmanaged: [], warnings: [] };
    }
    const approved = own(facts.declared.accounts, account) ?? {};
    const held = own(facts.held, account) ?? {};
    return {
      account,
      blocked: null,
      steps: stepsOf(facts, account).map(({ action, device, fingerprint }) => ({
        account,
        action,
        device,
        fingerprint,
      })),
      unmanaged: readKeys(seen.file ?? '')
        .filter(
          ({ authority, key }) =>
            !key || authority || !(Object.hasOwn(approved, key.id) || Object.hasOwn(held, key.id)),
        )
        .map(({ comment, key }) => ({
          comment,
          fingerprint: key?.fingerprint ?? null,
          type: key?.type ?? null,
        })),
      warnings: [...removalWarnings(facts, account, seen.file), ...stateWarnings(account, seen)],
    };
  });
}
