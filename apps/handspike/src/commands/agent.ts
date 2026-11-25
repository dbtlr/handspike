import { Command } from '@loomcli/core';

import { agentApply, agentCapture } from '../actions/agent.js';

/**
 * The target-side half of handspike. A controller runs these over SSH, or in-process for its own
 * machine. They read a host description on stdin and write JSON to stdout. This is hq's controller
 * and agent, which ADR-0001 replaces; see docs/decisions/README.md.
 */
export const capture = new Command('capture', {
  description: 'Capture this machine for a controller. Reads the host as JSON on stdin.',
})
  .argument('host', {
    description: 'The host description, as JSON.',
    required: true,
    stdin: true,
    type: 'content',
  })
  .action(agentCapture);

export const apply = new Command('apply', {
  description: 'Run operations for a controller. Reads { host, operations } as JSON on stdin.',
})
  .argument('request', {
    description: 'The host and operations, as JSON.',
    required: true,
    stdin: true,
    type: 'content',
  })
  .action(agentApply);

export const agentCommand = new Command('agent', {
  description: 'Target-side commands a controller runs.',
  hidden: true,
})
  .command(capture)
  .command(apply);
