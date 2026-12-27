import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import { accountName } from '@handspike/api/inventory.js';
import { ConnectionError } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';

import { connectAgent } from '../connection.js';
import { inventoryRunner } from '../inventory.js';

export const serveCommand = new Command('serve', {
  description: 'Send heartbeats to the Hub until stopped.',
})
  .option('pairing', { description: 'Private Node pairing file.', required: true, type: 'string' })
  .option('inventory-as', {
    description: 'Trust Hub recipes to run as this non-root local account.',
    type: 'string',
    validate: accountName,
  })
  .option('inventory-sudo', {
    description: 'Use a pre-authorized noninteractive sudo switch for the inventory account.',
    type: 'boolean',
  })
  .option('allow-apply', {
    description: 'Allow reviewed changes and requested tasks under the inventory account.',
    type: 'boolean',
  })
  .option('allow-scheduled', {
    description: 'Also allow tasks that a Hub schedule starts, without a request.',
    type: 'boolean',
  })
  .requires('allow-apply', 'inventory-as')
  .requires('allow-scheduled', 'allow-apply')
  .requires('inventory-sudo', 'inventory-as')
  .action(async ({ host, options, signal, out }) => {
    const path = resolve(host.cwd, options.pairing);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.mode & 0o077) {
        throw new Error('Invalid file mode');
      }
      const pair = pairing.parse(JSON.parse(readFileSync(path, 'utf8')));
      const reader = options['inventory-as']
        ? inventoryRunner(
            host,
            options['inventory-as'],
            options['inventory-sudo'],
            options['allow-apply'],
            options['allow-scheduled'],
          )
        : undefined;
      connectAgent(
        pair,
        signal,
        (message) => {
          void out.warn(message);
        },
        reader,
      );
    } catch {
      throw new ConnectionError(
        'Check --pairing. Supply a valid, private pairing file (mode 0600).',
      );
    }
    if (!signal.aborted) {
      await once(signal, 'abort');
    }
  });
