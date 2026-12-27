import { resolve } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { Command, FatalError, plugin } from '@loomcli/core';
import type { Middleware, Plugin } from '@loomcli/core';
import { z } from 'zod';

import { openSession } from '../access/session.js';

export const sshCommand = new Command('ssh', {
  description: 'Open an SSH session on a Node by its name, or run one command there.',
})
  .argument('node', {
    description: 'Node to log in to.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .option('user', {
    description:
      "Account to log in to, one of the Node's login accounts. Its default when omitted.",
    type: 'string',
  })
  .option('fleet', {
    description: 'Fleet workspace that holds fleet.json.',
    required: true,
    type: 'string',
  })
  .option('state', { description: 'Private Hub directory.', required: true, type: 'string' })
  .passthrough({ description: "Command for the account's shell on the Node." })
  .action(() => {
    // Only an invocation by name comes here, and it has no terminal to hand to ssh.
    throw new FatalError('Run handspike ssh from a command line.');
  });

// A middleware reads what the command line gave as untyped values, already validated above.
const given = z.object({
  args: z.object({ node: z.string() }),
  options: z.object({ fleet: z.string(), state: z.string(), user: z.string().optional() }),
});

const middleware: Middleware<typeof sshStatus> = async (context) => {
  const { command, host, invokedBy, out, request, signal } = context;
  if (command.path.join(' ') === 'ssh' && request !== null && invokedBy === 'argv') {
    const { args, options } = given.parse(request);
    context.exitCode = await openSession({
      command: request.passthrough,
      fleet: resolve(host.cwd, options.fleet),
      host,
      node: args.node,
      out,
      signal,
      state: resolve(host.cwd, options.state),
      user: options.user,
    });
  } else {
    await context.next();
  }
};

/**
 * Runs `handspike ssh` in place of its action. An action can end a run with 0, or with 1 to 125
 * through a failure that prints a message. The status of a remote command can be anything up to 255
 * and needs no message, and in Loom only a middleware that takes over can state that. Move this
 * into the action once Loom lets an action state a child program's status.
 */
export function sshStatus(): Plugin {
  return plugin('handspike/ssh-status', {
    middleware: { activate: 'always', load: async () => ({ default: middleware }) },
  });
}
