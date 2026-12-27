import { resolve, join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { request } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

export const pairCommand = new Command('pair', {
  description: 'Register a Node and print the path to its private pairing file.',
})
  .argument('node', {
    description: 'A lowercase DNS label for this Node.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .option('state', { description: 'Private Hub directory.', required: true, type: 'string' })
  .result<{ file: string }>({ views: { json: json() } })
  .action(async ({ args, options, out, host }) => {
    const dir = resolve(host.cwd, options.state);
    await request(dir, args.node);
    await out.results({ file: join(dir, 'pairings', `${args.node}.json`) });
  });
