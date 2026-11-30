import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

const host = { name: 'box', os: 'debian' };

const write = {
  id: 'files.file:~/.zshrc',
  formula: 'files.file',
  formulaVersion: 2,
  inputs: { path: '~/.zshrc', content: 'new\n', replaces: null },
  requires: [],
};

function agentApply(home: string, operations: unknown) {
  return mockProcess({
    argv: ['agent', 'apply'],
    env: { HOME: home },
    stdin: JSON.stringify({ host, operations }),
  });
}

test('agent apply runs the operations it reads and prints their results', async () => {
  const home = mkdtempSync(join(tmpdir(), 'handspike-agent-'));
  const mock = agentApply(home, [write]);
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toEqual([
    expect.objectContaining({ id: 'files.file:~/.zshrc', status: 'completed' }),
  ]);
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toBe('new\n');
});

test('agent apply refuses operations that are not operations, and runs none of them', async () => {
  const home = mkdtempSync(join(tmpdir(), 'handspike-agent-'));
  const mock = agentApply(home, [write, { id: 'x', formula: 'files.file', inputs: {} }]);
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('The operations on stdin are not valid operations');
  expect(mock.stdout.text).toBe('');
});
