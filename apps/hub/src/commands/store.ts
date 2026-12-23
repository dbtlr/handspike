import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import {
  confirmStoreRestore,
  exportStoreKey,
  resetHubStore,
  restoreStoreKey,
  rotateStoreKey,
} from '../actions/store.js';
import type { TrustedNode } from '../database/node-list.js';
import { databaseOption } from './database-option.js';

const fileArgument = {
  description: 'The recovery key file. A relative path is read from the working folder.',
  required: true,
} as const;

export const exportKeyCommand = new Command('export-key', {
  description:
    "Write the store key to a file as the recovery key, with mode 0600, for the fleet's owner to keep off the Hub. It refuses a file that exists, and never prints the key.",
})
  .argument('file', fileArgument)
  .options(databaseOption)
  .action(exportStoreKey);

export const restoreKeyCommand = new Command('restore-key', {
  description:
    'Put a recovery key in place as the store key file of a rebuilt Hub. It refuses when a store key file is in place, or when the recovery key is not the key the database records.',
})
  .argument('file', fileArgument)
  .options(databaseOption)
  .action(restoreStoreKey);

export const rotateKeyCommand = new Command('rotate-key', {
  description:
    'Make a new store key and encrypt every entry again under it. A running Hub needs no restart. A recovery key exported earlier no longer opens the database, only copies of it made before the rotation, so export a new one. It refuses on a store that does not open.',
})
  .options(databaseOption)
  .action(rotateStoreKey);

export const resetCommand = new Command('reset', {
  description:
    'Delete every entry of the store and make a new store key, for a Hub whose store key and recovery key are both lost. Every Node must then be paired again. It refuses while a store key file is in place.',
})
  .options(databaseOption)
  .option('yes', {
    description: 'Delete every entry of the store without asking.',
    short: 'y',
    type: 'boolean',
  })
  .action(resetHubStore);

export const confirmRestoreCommand = new Command('confirm-restore', {
  description:
    'End the restore hold. It lists every Node the database holds as paired or revoked, so that each Node revoked after the database was copied can be revoked again, and each Node paired after it paired again, before the Hub starts. It stops each procedure and rollback that was running in the copy, and ends what the copy says a Node is still owed, so plan every Node again once the Hub runs. The list is written to stdout as JSON.',
})
  .options(databaseOption)
  .rows<TrustedNode>({ views: { json: json() } })
  .action(confirmStoreRestore);

/** The store's key, its recovery, and the restore hold, on the Hub's own command line. */
export const storeCommand = new Command('store', {
  description:
    "Recover, rotate and reset the key of the Hub's encrypted store, and end the restore hold.",
})
  .command(confirmRestoreCommand)
  .command(exportKeyCommand)
  .command(resetCommand)
  .command(restoreKeyCommand)
  .command(rotateKeyCommand);
