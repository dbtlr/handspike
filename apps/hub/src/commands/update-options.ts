import { optionSet } from '@loomcli/core';
import { z } from 'zod';

import { defaultReinstallBoundMs, defaultUpdateCallBoundMs } from '../update/runner.js';

const secondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, 'Give a whole number of seconds from 1.')
  .transform(Number)
  .refine(Number.isSafeInteger, 'Give a whole number of seconds from 1.');

/**
 * The bounds of the first two steps that bring a Node to the Hub's version (ADR-0040, ADR-0041), in
 * seconds, which `serve` takes: it runs the steps, `node update`'s included (ADR-0054).
 */
export const updateBoundOptions = optionSet({
  'reinstall-bound': {
    default: String(defaultReinstallBoundMs / 1000),
    description:
      "How many seconds step 2, the reinstall over SSH, has to bring a Node to the Hub's version before the operator is needed.",
    env: 'HANDSPIKE_HUB_REINSTALL_BOUND',
    type: 'string',
    validate: secondsSchema,
  },
  'update-call-bound': {
    default: String(defaultUpdateCallBoundMs / 1000),
    description:
      "How many seconds step 1, the Agent's update call, has to bring a Node to the Hub's version before step 2 starts. It must outlast the longest operation an Agent lets finish.",
    env: 'HANDSPIKE_HUB_UPDATE_CALL_BOUND',
    type: 'string',
    validate: secondsSchema,
  },
});
