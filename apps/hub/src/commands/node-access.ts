import { planDigestSchema } from '@handspike/api/requests.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import type { manageAccess } from '../access/access.js';
import { accessForNodes } from '../actions/node-access.js';
import { buildsOption } from './builds-option.js';
import { databaseOption } from './database-option.js';

export const nodeAccessCommand = new Command('access', {
  description:
    'Plan additional account and device key changes over operator-provided SSH. Supply reviewed digests to apply. Results show each Node separately, including every unconfirmed revocation.',
})
  .option('recipe', {
    description: 'The explicit server access recipe in JSON, with only public keys.',
    required: true,
    type: 'string',
  })
  .option('identity-file', {
    description: 'The administrator SSH identity file on this Hub. The private key stays here.',
    required: true,
    type: 'string',
  })
  .option('approve', {
    description: 'Apply the reviewed plan for one Node. Repeat with each approved digest.',
    multiple: true,
    type: 'string',
    validate: planDigestSchema,
  })
  .option('approve-last-key', {
    description:
      'Approve warned last-key removals after verification of separate administrator access.',
    type: 'boolean',
  })
  .requires('approve-last-key', 'approve')
  .options(databaseOption)
  .options(buildsOption)
  .result<Awaited<ReturnType<typeof manageAccess>>>({ views: { json: json() } })
  .action(accessForNodes);
