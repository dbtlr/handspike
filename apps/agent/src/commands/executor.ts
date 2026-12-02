import { Command } from '@loomcli/core';

import { serveExecutorSession } from '../actions/executor.js';

export const executorCommand = new Command('executor', {
  description:
    'Serve the executor of this account over the executor protocol on stdin and stdout. The Hub runs it over SSH to act on the machine.',
  hidden: true,
})
  .stdin({
    description: 'The calls of the executor protocol, one JSON object per line.',
    required: true,
  })
  .action(serveExecutorSession);
