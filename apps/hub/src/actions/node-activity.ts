import type { ActionHandler } from '@loomcli/core';

import type { nodeActivityCommand } from '../commands/node-activity.js';
import { readActivity } from '../database/activity.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom } from './serve.js';

export const showActivity: ActionHandler<typeof nodeActivityCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    await out.results(readActivity(database, args.node, options.limit, options.before));
  } finally {
    database.close();
  }
};
