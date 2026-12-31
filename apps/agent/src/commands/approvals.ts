import { nodeName } from '@handspike/api/connection.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import {
  ListBusyError,
  approve,
  digest,
  privilegedPaths,
  readApprovals,
  withdraw,
} from '../approvals.js';
import type { Approvals } from '../approvals.js';

type Answer = { approvals: Approvals };

const name = {
  description: 'Your name for this approval, such as the name of the recipe.',
  required: true,
  type: 'string',
  validate: nodeName,
} as const;
const unchanged = (error: unknown) =>
  error instanceof ListBusyError
    ? 'Another command changes the approvals. Nothing was changed. Run this again.'
    : 'Cannot change the approvals. Run this with sudo, and check that only root can write /etc/handspike.';

export const approveCommand = new Command('approve', {
  description: 'Let one exact recipe bundle act as root on this Node, for the named actions.',
})
  .argument('name', name)
  .option('bundle', {
    description: 'SHA-256 that handspike-hub bundle printed for the code you reviewed.',
    required: true,
    type: 'string',
    validate: digest,
  })
  .option('action', {
    description: 'Action that the bundle may be asked for. Repeat it for each one.',
    multiple: true,
    required: true,
    type: 'string',
  })
  .option('task', {
    description: 'Task that may use these actions without a review. Repeat it for each one.',
    multiple: true,
    type: 'string',
  })
  .result<Answer>({ views: { json: json() } })
  .action(async ({ args, options: { action: actions, bundle, task: tasks }, out }) => {
    let holder: string | undefined;
    try {
      holder = approve(privilegedPaths, args.name, { actions, bundle, tasks });
    } catch (error) {
      out.fatal(unchanged(error));
    }
    if (holder) {
      out.fatal(`This bundle is already approved as ${holder}. Withdraw that one first.`);
    }
    await out.results({ approvals: readApprovals(privilegedPaths) });
  });

export const withdrawCommand = new Command('withdraw', {
  description: 'End an approval. A change that already runs finishes.',
})
  .argument('name', name)
  .result<Answer>({ views: { json: json() } })
  .action(async ({ args, out }) => {
    let found = false;
    try {
      found = withdraw(privilegedPaths, args.name);
    } catch (error) {
      out.fatal(unchanged(error));
    }
    if (!found) {
      out.fatal(
        `Nothing is approved as ${args.name}. List the names with handspike-agent approvals.`,
      );
    }
    await out.results({ approvals: readApprovals(privilegedPaths) });
  });

export const approvalsCommand = new Command('approvals', {
  description: 'List the recipe bundles that may act as root on this Node.',
})
  .result<Answer>({ views: { json: json() } })
  .action(async ({ out }) => {
    let approvals: Approvals = {};
    try {
      approvals = readApprovals(privilegedPaths);
    } catch {
      out.fatal('The approval list is unreadable, or others than root can change it.');
    }
    await out.results({ approvals });
  });
