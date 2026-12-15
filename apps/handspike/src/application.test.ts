import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { readExtension } from '@loomcli/core';
import type { CommandNode } from '@loomcli/core';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';
import { assertAssembles, mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from './application.js';

// Keep this test. It is the check that the whole application assembles, so a fault only the
// assembled application reveals fails CI rather than the operator's first run.
test('the application assembles', () => {
  assertAssembles(handspike);
});

// Every Command under `node`, the node itself included.
const commandsUnder = (node: CommandNode): CommandNode[] => [
  node,
  ...node.children.flatMap(commandsUnder),
];

test('the MCP server serves exactly the requests to the Hub: plan, apply, and state', () => {
  const tools = commandsUnder(handspike.inspect().root)
    .filter((node) => readExtension(node, mcpCommand) !== undefined)
    .map((node) => node.path.join(' '));
  expect(tools).toEqual(['plan', 'apply', 'state']);
});

test('skills install --project puts the recipe skill in the checkout, with references for plan, apply and state', async () => {
  const checkout = makeScratchDirectory('skills-install');
  mkdirSync(join(checkout, '.git'));
  const mock = mockProcess({
    argv: ['skills', 'install', '--project'],
    cwd: checkout,
    env: { HOME: join(checkout, 'home') },
  });
  await expect(handspike.run({ process: mock })).resolves.toBe(0);
  for (const agents of ['.claude', '.agents']) {
    const skill = join(checkout, agents, 'skills', 'handspike-recipes');
    expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toMatch(
      /^---\nname: handspike-recipes\n/,
    );
    expect(readdirSync(join(skill, 'references', 'commands')).toSorted()).toEqual([
      'handspike-apply.md',
      'handspike-plan.md',
      'handspike-state.md',
      'index.md',
    ]);
  }
});
