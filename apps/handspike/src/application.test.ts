import { readExtension } from '@loomcli/core';
import type { CommandNode } from '@loomcli/core';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';
import { assertAssembles } from '@loomcli/testing';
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
