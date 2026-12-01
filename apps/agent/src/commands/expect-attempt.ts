import { attemptIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';

import { expectAttempt } from '../actions/expect-attempt.js';

export const expectAttemptCommand = new Command('expect-attempt', {
  description:
    'Record the attempt the next start is to complete. The Hub runs it while reinstalling the Agent.',
  hidden: true,
})
  .argument('attempt', {
    description: 'The attempt identity, a UUID in lower case.',
    required: true,
    validate: attemptIdentitySchema,
  })
  .option('state', {
    description: 'The Agent state folder. Defaults to the one the installed service names.',
    type: 'string',
  })
  .action(expectAttempt);
