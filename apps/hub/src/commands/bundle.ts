import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { bundleDigest } from '@handspike/service/bundle-digest.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { buildRecipe } from '../fleet.js';

type Bundle = { bundle: string; file?: string; recipe: string };

export const bundleCommand = new Command('bundle', {
  description: 'Build a recipe as Nodes receive it and print the SHA-256 that a Node approves.',
})
  .argument('recipe', {
    description: 'Recipe name in the workspace.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .option('fleet', { description: 'Reviewed workspace.', required: true, type: 'string' })
  .option('out', { description: 'Also write the code to this new file.', type: 'string' })
  .result<Bundle>({ views: { json: json() } })
  .action(async ({ args: { recipe }, host, options, out }) => {
    const fleet = resolve(host.cwd, options.fleet);
    const code = await buildRecipe({ fleet, host }, recipe).catch(() =>
      out.fatal('Cannot build the recipe. Check its name, --fleet and the installed dependencies.'),
    );
    const answer: Bundle = { bundle: bundleDigest(code), recipe };
    if (options.out) {
      answer.file = resolve(host.cwd, options.out);
      try {
        writeFileSync(answer.file, code, { flag: 'wx' });
      } catch {
        out.fatal('Cannot write --out. Choose a new file in an existing directory.');
      }
    }
    await out.results(answer);
  });
