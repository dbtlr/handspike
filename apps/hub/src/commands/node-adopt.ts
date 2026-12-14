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
    'Make a machine a Node over SSH (ADR-0033): log in as the declared account with the bootstrap password, read from standard input, inspect the machine, authorize the Hub\'s key there, place the Agent, pair it through its pairing request, which the Hub approves itself, and wait until it has reported under the pairing the Hub holds. A declaration with "pattern": "server" sets up the Hub\'s own account and sudo rule first. An Agent whose account has no desktop session on macOS is paired and awaits its first report, which comes at the account\'s next login. The inspection result, run and each operation\'s status are written to stdout as JSON.',
})
  .stdin({ description: 'The bootstrap password, as one line.', required: true })
  .option('declaration', {
    description:
      "The JSON file that declares the machine: its address, host keys, bootstrap account, accounts, and the Hub's HTTPS origin. The Hub must already serve there. It stands in for the Fleet configuration's declaration of machines.",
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
