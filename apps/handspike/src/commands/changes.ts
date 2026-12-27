import { resolve } from 'node:path';

import type { Attempt, Plans } from '@handspike/api/changes.js';
import { nodeName } from '@handspike/api/connection.js';
import type { History } from '@handspike/api/tasks.js';
import { applyPlan, planChanges, readHistory } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';

const state = { description: 'Private Hub directory.', required: true, type: 'string' } as const;
const recipe = {
  description: 'Recipe name in the Hub workspace.',
  required: true,
  type: 'string',
  validate: nodeName,
} as const;
const node = {
  description: 'Limit the result to one Node.',
  type: 'string',
  validate: nodeName,
} as const;

export const planCommand = new Command('plan', {
  description: 'Preview recipe changes and issue one plan ID per eligible Node.',
  extensions: [
    mcpCommand({ annotations: { destructive: false, openWorld: true, readOnly: false } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .option('node', node)
  .option('hand-back', {
    description: 'Only release items losing their last selection, leaving them installed.',
    type: 'boolean',
  })
  .requires('hand-back', 'node')
  .result<Plans>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    const dir = resolve(host.cwd, options.state);
    await out.results(
      await planChanges(dir, options.recipe, options.node, options['hand-back'], signal),
    );
  });

export const applyCommand = new Command('apply', {
  description: 'Apply one reviewed Node plan. This can remove managed items.',
  extensions: [
    mcpCommand({ annotations: { destructive: true, openWorld: true, readOnly: false } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .option('plan', {
    description: 'Single-use ID from the reviewed preview.',
    required: true,
    type: 'string',
  })
  .result<Attempt>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(
      await applyPlan(resolve(host.cwd, options.state), options.recipe, options.plan, signal),
    );
  });

export const historyCommand = new Command('history', {
  description:
    'Read dated plans, apply attempts and task runs, including interrupted or missed work.',
  extensions: [
    mcpCommand({ annotations: { destructive: false, openWorld: false, readOnly: true } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .option('node', node)
  .result<History>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(
      await readHistory(resolve(host.cwd, options.state), options.recipe, options.node, signal),
    );
  });
