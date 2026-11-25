import { Command } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';

import { listApps } from '../actions/apps.js';

/** One installed app, as `handspike apps` prints it. */
export type AppRow = {
  name: string;
  version: string;
  /** Where the app came from on the host: `cask:ghostty`, `app-store`, `manual`. */
  source: string;
  /** How the layers declare it, or `unmanaged`. */
  declared: string;
};

export const appsCommand = new Command('apps', {
  description: 'List the apps installed on a host. Defaults to this machine. Changes nothing.',
})
  .argument('host', { description: 'The host to list. Omit it for this machine.' })
  .option('from-state', {
    type: 'boolean',
    description: 'Read the last capture in state/ instead of looking at this machine now.',
  })
  .rows<AppRow>({
    views: {
      table: table({
        columns: [
          { key: 'name', header: 'APP' },
          { key: 'version', header: 'VERSION' },
          { key: 'source', header: 'SOURCE' },
          { key: 'declared', header: 'DECLARED' },
        ],
      }),
    },
  })
  .action(listApps);
