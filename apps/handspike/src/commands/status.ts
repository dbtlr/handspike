import { resolve } from 'node:path';

import type { StatusRows } from '@handspike/api/connection.js';
import { readStatus } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

export const statusCommand = new Command('status', {
  description: 'List all Nodes with their connection status and last authenticated heartbeat.',
})
  .option('state', { description: 'Private Hub directory.', required: true, type: 'string' })
  .result<StatusRows>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(await readStatus(resolve(host.cwd, options.state), signal));
  });
