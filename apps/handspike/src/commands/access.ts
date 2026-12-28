import { resolve } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { Command, optionSet } from '@loomcli/core';
import type { Host, OnShutdown } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { z } from 'zod';

import { applyAccess, forgetAccess, planAccess } from '../access/access.js';
import type { Request } from '../access/access.js';
import { AccessError } from '../access/declaration.js';
import type { Attempt, Forgotten, Plan } from '../access/record.js';

const hub = optionSet({
  state: { description: 'Private Hub directory.', required: true, type: 'string' },
});
const shared = optionSet({
  fleet: {
    description: 'Fleet workspace that holds fleet.json.',
    required: true,
    type: 'string',
  },
  'sudo-password-stdin': {
    description: 'Read the sudo password from the first line of standard input.',
    type: 'boolean',
  },
});

async function readPassword(host: Host): Promise<string> {
  let text = '';
  if (!host.terminal.stdin.isTTY) {
    for await (const chunk of host.stdin) {
      text += String(chunk);
      if (text.includes('\n')) {
        break;
      }
    }
  }
  const [password = ''] = text.split(/\r?\n/u);
  if (!password) {
    throw new AccessError('Pipe the sudo password to standard input as its first line.');
  }
  return password;
}

async function requestFrom(
  { host, onShutdown, signal }: { host: Host; onShutdown: OnShutdown; signal: AbortSignal },
  options: { fleet: string; state: string; 'sudo-password-stdin': boolean },
): Promise<Request> {
  return {
    fleet: resolve(host.cwd, options.fleet),
    host,
    onShutdown,
    password: options['sudo-password-stdin'] ? await readPassword(host) : null,
    signal,
    state: resolve(host.cwd, options.state),
  };
}

const planCommand = new Command('plan', {
  description: 'Preview the public keys to add and remove on one Node, and issue a plan ID.',
})
  .options(hub)
  .options(shared)
  .option('node', {
    description: 'Node to read.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .option('record', {
    description:
      'Answer a plan that stopped at another machine or account: keep the keys on record, or reset them.',
    type: 'string',
    validate: z.enum(['keep', 'reset']),
  })
  .result<Plan>({ views: { json: json() } })
  .action(async ({ host, onShutdown, options, out, signal }) => {
    const request = await requestFrom({ host, onShutdown, signal }, options);
    await out.results(await planAccess(request, options.node, options.record ?? null));
  });

const applyCommand = new Command('apply', {
  description: 'Apply one reviewed plan. This can remove the last key of an account.',
})
  .options(hub)
  .options(shared)
  .option('plan', {
    description: 'Single-use ID from the reviewed preview.',
    required: true,
    type: 'string',
  })
  .result<Attempt>({ views: { json: json() } })
  .action(async ({ host, onShutdown, options, out, signal }) => {
    const request = await requestFrom({ host, onShutdown, signal }, options);
    await out.results(await applyAccess(request, options.plan));
  });

const forgetCommand = new Command('forget', {
  description: 'Clear what is on record for a Node that is gone, without a connection to it.',
})
  .options(hub)
  .option('node', {
    description: 'Node to clear.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .result<Forgotten>({ views: { json: json() } })
  .action(async ({ host, options, out }) => {
    const forgotten = forgetAccess(resolve(host.cwd, options.state), options.node);
    await out.results(forgotten);
    await out.info(`Nothing changed on the machine of ${options.node}.`);
    if (forgotten.keys.length) {
      await out.warn('The keys that were on record may still be installed there and still work.');
    }
  });

export const accessCommand = new Command('access', {
  description: 'Manage which devices can log in to the accounts of a Node over SSH.',
})
  .command(planCommand)
  .command(applyCommand)
  .command(forgetCommand);
