import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { providerIds } from '@handspike/engine/providers/index.js';
import { Command } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';
import { oneOf } from '@loomcli/validators';

import { captureHost } from '../actions/capture.js';

export const captureCommand = new Command('capture', {
  description: 'Observe a host, read-only, and record it in state/<host>/.',
})
  .option('host', { type: 'string', description: 'The host to capture. Defaults to this machine.' })
  .option('only', {
    type: 'string',
    multiple: true,
    validate: oneOf(providerIds),
    description: 'Capture only this provider. Repeat for several.',
  })
  .rows<CaptureOutcome>({
    views: {
      table: table({
        columns: [
          { key: 'provider', header: 'PROVIDER' },
          { key: 'status', header: 'STATUS' },
          { key: 'summary', header: 'SUMMARY' },
        ],
      }),
    },
  })
  .action(captureHost);
