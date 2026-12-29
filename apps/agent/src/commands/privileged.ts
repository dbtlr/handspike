import type { reply, unknownCommand } from '@handspike/api/inventory.js';
import { accountName } from '@handspike/api/inventory.js';
import { Command } from '@loomcli/core';
import { jsonl } from '@loomcli/plugins/format/views';
import type { z } from 'zod';

import { privilegedPaths } from '../approvals.js';
import { answerPrivileged } from '../privileged.js';
import { ownUnit } from '../service-unit.js';

type Answer = z.infer<typeof reply> | z.infer<typeof unknownCommand>;

export const privilegedCommand = new Command('privileged', {
  description: 'Answer one request of the Agent as root. Only systemd starts this.',
  hidden: true,
})
  .option('inventory-as', {
    description: 'The account that runs recipes, as root set it in the service unit.',
    required: true,
    type: 'string',
    validate: accountName,
  })
  .stdin({ description: 'The request.', required: true })
  // Compact, because the Agent and the Hub limit the size of an answer.
  .result<Answer>({ views: { jsonl: jsonl() } })
  .action(async ({ host, options, out, signal, stdin }) => {
    // eslint-disable-next-line @loomcli/host-bypass -- The host does not name the account.
    if (process.geteuid?.() !== privilegedPaths.owner) {
      out.fatal('This command runs as root, started by handspike-privileged.socket.');
    }
    const answer = await answerPrivileged(
      host,
      { account: options['inventory-as'], paths: privilegedPaths, unit: ownUnit() },
      await stdin.text(),
      signal,
    );
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- It was built or checked there.
    await out.results(JSON.parse(answer) as Answer);
  });
