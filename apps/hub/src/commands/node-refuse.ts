import { Command } from '@loomcli/core';
import { z } from 'zod';

import { refuseRequest } from '../actions/node.js';
import { databaseOption } from './database-option.js';

const requestNumberSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, 'Give the number node requests shows, a whole number from 1.')
  .transform(Number)
  .refine(Number.isSafeInteger, 'Give the number node requests shows, a whole number from 1.');

export const nodeRefuseCommand = new Command('refuse', {
  description: 'Refuse a pending pairing request by the number node requests shows, which ends it.',
})
  .argument('number', {
    description: 'The number of the pairing request, as node requests shows it.',
    required: true,
    validate: requestNumberSchema,
  })
  .options(databaseOption)
  .action(refuseRequest);
