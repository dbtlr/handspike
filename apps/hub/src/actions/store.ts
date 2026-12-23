import type { Database } from 'bun:sqlite';
import { resolve } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_USAGE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type {
  confirmRestoreCommand,
  exportKeyCommand,
  resetCommand,
  restoreKeyCommand,
  rotateKeyCommand,
} from '../commands/store.js';
import { behindStore } from '../database/behind.js';
import { trustedNodes } from '../database/node-list.js';
import type { TrustedNode } from '../database/node-list.js';
import { openDatabase } from '../database/open.js';
import { procedureStore } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import { exportKey, resetStore, restoreKey, rotateKey } from '../store/keys.js';
import { confirmRestore } from '../store/state.js';
import { databasePathFrom } from './serve.js';

// The `store` commands. Each opens the database without the store's check, because it
// is what repairs the files that check reads, and makes the checks of its own that it needs.

type StoreHost = Parameters<typeof databasePathFrom>[0];

const openForStore = (host: StoreHost, database: string | undefined) =>
  openDatabase(databasePathFrom(host, database), { create: false, store: 'unchecked' });

/** `store reset` was run without `--yes`. */
export class ResetNotConfirmedError extends FatalError {
  static override readonly code = 'reset-not-confirmed';
  static override readonly exitCode = EX_USAGE;

  constructor() {
    super(
      'Resetting the store deletes every entry, so every Node must be paired again and a Hub that serves TLS makes a new trust anchor. Pass --yes to reset it.',
    );
    this.name = 'ResetNotConfirmedError';
  }
}

export const exportStoreKey: ActionHandler<typeof exportKeyCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const to = resolve(host.cwd, args.file);
  const database = openForStore(host, options.database);
  try {
    exportKey(database, to);
  } finally {
    database.close();
  }
  await out.info(
    `Wrote the recovery key to ${to}. Keep it off the Hub: with a copy of the database it rebuilds the Hub.`,
  );
};

export const restoreStoreKey: ActionHandler<typeof restoreKeyCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const from = resolve(host.cwd, args.file);
  const database = openForStore(host, options.database);
  try {
    restoreKey(database, from);
  } finally {
    database.close();
  }
  await out.info(
    'Put the recovery key in place as the store key file. A rebuilt Hub is in the restore hold: run handspike-hub store confirm-restore before it starts.',
  );
};

export const rotateStoreKey: ActionHandler<typeof rotateKeyCommand> = async ({
  host,
  options,
  out,
}) => {
  const database = openForStore(host, options.database);
  try {
    rotateKey(database);
  } finally {
    database.close();
  }
  await out.info(
    'Made a new store key and encrypted every entry again under it. A recovery key exported before now no longer opens this database, only copies of it made before now: export a new one with handspike-hub store export-key.',
  );
};

export const resetHubStore: ActionHandler<typeof resetCommand> = async ({ host, options, out }) => {
  if (!options.yes) {
    throw new ResetNotConfirmedError();
  }
  const database = openForStore(host, options.database);
  try {
    resetStore(database);
  } finally {
    database.close();
  }
  await out.info(
    "Deleted every entry of the store and made a new store key. Pair every Node again, by running the Agent's pair on it and approving it with node approve, or with node adopt, and export a recovery key with handspike-hub store export-key.",
  );
};

function describeTrusted(node: TrustedNode): string {
  if (node.revokedAt !== null) {
    return `${node.node}: revoked at ${node.revokedAt}.`;
  }
  const again = node.pairing === 'pair-again' ? ', with no Hub credential' : '';
  return `${node.node}: paired at ${node.pairedAt}${again}.`;
}

/** What the end of the hold ended of the copy: procedures by name, and what Nodes were owed. */
type Ended = { readonly behind: readonly NodeIdentity[]; readonly procedures: readonly string[] };

// The copy may say that a procedure still runs which went on, or ended, after the copy was made. To
// go on from it could run an action a second time under one approval. It may also say that a Node is
// owed work the Hub has delivered since, and catch-up for that Node could send it an edit that no one
// applied. So the Hub goes on with neither. An Agent that is still at work on a run of the copy starts no
// more of it, and one that ended it since says so again.
function endRestoredWork(database: Database, at: string): Ended {
  const store = procedureStore(database);
  const procedures = store.running().map((run) => {
    const { procedure } = (store.get(run) ?? store.getRollback(run))!;
    store.stop(
      run,
      'The database was restored from a copy, so the Hub does not know what ran after it was made.',
      at,
    );
    return procedure;
  });
  releaseStore(database).forgetMissed();
  return { behind: behindStore(database).forget(), procedures };
}

export const confirmStoreRestore: ActionHandler<typeof confirmRestoreCommand> = async ({
  host,
  options,
  out,
}) => {
  const database = openForStore(host, options.database);
  let nodes: TrustedNode[];
  let confirmed: boolean;
  let ended: Ended = { behind: [], procedures: [] };
  try {
    nodes = trustedNodes(database);
    // One transaction, so no Hub finds the restore confirmed and the copy's work still going.
    ({ confirmed } = confirmRestore(database, () => {
      ended = endRestoredWork(database, new Date().toISOString());
    }));
  } finally {
    database.close();
  }
  await out.results(nodes);
  if (!confirmed) {
    await out.info('The Hub is not in the restore hold. Nothing changed.');
    return;
  }
  const trusted =
    nodes.length === 0
      ? 'The database trusts no Node.'
      : `The database trusts these Nodes:\n${nodes.map(describeTrusted).join('\n')}`;
  const stopped =
    ended.procedures.length === 0
      ? ''
      : `\nStopped ${ended.procedures.join(', ')}, because the Hub does not know what ran after this database was copied. Check the Nodes before you start or roll back a procedure.`;
  const behind =
    ended.behind.length === 0
      ? ''
      : `\nThese Nodes were owed work when this database was copied and are no longer behind: ${ended.behind.join(', ')}.`;
  await out.info(
    `Ended the restore hold. ${trusted}${stopped}${behind}\nBefore the Hub starts, revoke each Node that was revoked or paired again after this database was copied.\nOnce the Hub runs, pair again each Node paired after the copy, recover each network hold that handspike-hub node list shows, then plan every Node again with handspike-hub node plan and apply what it still needs. This database does not know what the Hub recorded or sent after the copy, and the Hub finishes no apply or procedure from before the restore on its own.`,
  );
};
