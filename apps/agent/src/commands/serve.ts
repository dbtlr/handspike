import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import { ConnectionError } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';

import { connectAgent } from '../connection.js';

export const serveCommand = new Command('serve', {
  description: 'Send heartbeats to the Hub until stopped.',
})
  .option('pairing', { description: 'Private Node pairing file.', required: true, type: 'string' })
  .action(async ({ host, options, signal, out }) => {
    const path = resolve(host.cwd, options.pairing);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.mode & 0o077) {
        throw new Error('Invalid file mode');
      }
      const pair = pairing.parse(JSON.parse(readFileSync(path, 'utf8')));
      connectAgent(pair, signal, (message) => {
        void out.warn(message);
      });
    } catch {
      throw new ConnectionError(
        'Check --pairing. Supply a valid, private pairing file (mode 0600).',
      );
    }
    if (!signal.aborted) {
      await once(signal, 'abort');
    }
  });
