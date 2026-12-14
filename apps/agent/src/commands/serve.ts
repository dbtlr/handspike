import { Command } from '@loomcli/core';
import { z } from 'zod';

import { serveAgent } from '../actions/serve.js';
import { defaultCheckInSeconds, defaultListen } from '../serve-rules.js';

// A whole number of seconds from 1, written in plain digits.
const secondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, 'Give a whole number of seconds from 1.')
  .transform(Number)
  .refine(Number.isSafeInteger, 'Give a whole number of seconds from 1.');

export const serveCommand = new Command('serve', {
  description:
    'Run the Agent service on this Node: its connection to the Hub, which carries every call of the Hub, its health listener on the loopback address, and its local state-shift log.',
})
  .option('listen', {
    default: defaultListen,
    description:
      'The address to listen on, as host:port. It must be a loopback address, such as 127.0.0.1:7421 or [::1]:7421: the listener serves only health, to this Node.',
    env: 'HANDSPIKE_AGENT_LISTEN',
    type: 'string',
  })
  .option('check-in-interval', {
    default: String(defaultCheckInSeconds),
    description:
      'Seconds between check-ins, when the Agent captures this Node and reports it to the Hub, until the Node’s file in the Fleet configuration sets an interval, which the Hub names and the Agent keeps in place of this one. Each wait varies by up to a tenth.',
    type: 'string',
    validate: secondsSchema,
  })
  .option('state', {
    description:
      'The folder for the Agent state. Defaults to handspike-agent/state under $XDG_STATE_HOME, or under $HOME/.local/state.',
    env: 'HANDSPIKE_AGENT_STATE',
    type: 'string',
  })
  .action(serveAgent);
