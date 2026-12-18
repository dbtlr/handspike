import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { z } from 'zod';

import { showActivity } from '../actions/node-activity.js';
import type { ActivityRecord } from '../database/activity.js';
import { databaseOption } from './database-option.js';

const positive = z
  .string()
  .regex(/^[1-9]\d*$/u)
  .transform(Number)
  .pipe(z.int().positive());

export const nodeActivityCommand = new Command('activity', {
  description:
    'Print the latest changes pushed runs carry out, attempts, outcomes, job occurrences and hold transitions for one Node as JSON in Hub recording order. Reads the Hub database without contacting the Agent.',
})
  .argument('node', {
    description: 'The Node identity, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .option('limit', {
    default: '100',
    description: 'How many entries to return, from 1 to 500.',
    type: 'string',
    validate: positive.pipe(z.number().max(500)),
  })
  .option('before', {
    description: 'Show older entries by giving the first position from the previous page.',
    type: 'string',
    validate: positive,
  })
  .options(databaseOption)
  .rows<ActivityRecord>({ views: { json: json() } })
  .action(showActivity);
