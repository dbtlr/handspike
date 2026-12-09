import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { z } from 'zod';

import { adoptNode } from '../actions/adopt.js';
import type { AdoptionResult } from '../actions/adopt.js';
import { buildsOption } from './builds-option.js';
import { databaseOption } from './database-option.js';

const secondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, 'Give a whole number of seconds from 1.')
  .transform(Number)
  .refine(Number.isSafeInteger, 'Give a whole number of seconds from 1.');

export const nodeAdoptCommand = new Command('adopt', {
  description:
    "Make a machine a Node over SSH (ADR-0033): set up the Hub's own access with the bootstrap password, install and pair the Agent, and wait until it has reported under the pairing the Hub holds. The run and each operation's status are written to stdout as JSON.",
})
  .option('declaration', {
    description:
      'The JSON file that declares the machine, with its bootstrap password in plain text. Only for throwaway test machines until the Fleet configuration and the secret store declare machines.',
    required: true,
    type: 'string',
  })
  .option('wait', {
    default: '120',
    description:
      'How many seconds to wait, once the run completes, for the Agent to report under the pairing the Hub holds.',
    type: 'string',
    validate: secondsSchema,
  })
  .options(databaseOption)
  .options(buildsOption)
  .result<AdoptionResult>({ views: { json: json() } })
  .action(adoptNode);
