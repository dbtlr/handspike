import { Command } from '@loomcli/core';
import { z } from 'zod';
import { json } from '@loomcli/plugins/format/views';

import { adoptNode } from '../actions/adopt.js';
import type { AdoptionResult } from '../actions/adopt.js';
import { databaseOption } from './database-option.js';

const secondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, 'Give a whole number of seconds from 1.')
  .transform(Number)
  .refine(Number.isSafeInteger, 'Give a whole number of seconds from 1.');

export const nodeAdoptCommand = new Command('adopt', {
  description:
    "Make a machine a Node over SSH (ADR-0033): set up the Hub's own access with the bootstrap password, install and pair the Agent, and wait for its first report. The run and each operation's status are written to stdout as JSON.",
})
  .option('declaration', {
    description:
      'The JSON file that declares the machine, with its bootstrap password in plain text. Only for throwaway test machines until the Fleet configuration and the secret store declare machines.',
    required: true,
    type: 'string',
  })
  .option('wait', {
    default: '120',
    description: "How many seconds to wait for the Agent's first report once the run completes.",
    type: 'string',
    validate: secondsSchema,
  })
  .options(databaseOption)
  .result<AdoptionResult>({ views: { json: json() } })
  .action(adoptNode);
