import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { showJobs } from '../actions/node-jobs.js';
import type { JobStatus } from '../database/jobs.js';
import { databaseOption } from './database-option.js';

export const nodeJobsCommand = new Command('jobs', {
  description:
    'Print the last verified job installations and latest due occurrences on one Node as JSON. Reads the Hub database without contacting the Agent.',
})
  .argument('node', {
    description: 'The Node identity, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(databaseOption)
  .rows<JobStatus>({ views: { json: json() } })
  .action(showJobs);
