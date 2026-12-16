import type { ActionHandler } from '@loomcli/core';

import type { nodeJobsCommand } from '../commands/node-jobs.js';
import { readJobs } from '../database/jobs.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom } from './serve.js';

export const showJobs: ActionHandler<typeof nodeJobsCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const jobs = readJobs(database, args.node, new Date().toISOString());
    await out.results(
      jobs ??
        out.fatal(
          `Job installations on ${args.node} are unknown. Wait for a successful check-in and retry.`,
        ),
    );
  } finally {
    database.close();
  }
};
