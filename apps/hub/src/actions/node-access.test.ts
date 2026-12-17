import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { openDatabase } from '../database/open.js';

const recipe = { account: 'extra', keys: [], pattern: 'server', servers: [{ node: 'node-a' }] };

async function invoke(declaration: object, ...args: string[]) {
  const cwd = makeScratchDirectory('access-command');
  openDatabase(join(cwd, 'hub.db')).close();
  writeFileSync(join(cwd, 'server.json'), JSON.stringify(declaration));
  const mock = mockProcess({
    argv: [
      'node',
      'access',
      '--recipe',
      'server.json',
      '--identity-file',
      'id',
      '--database',
      'hub.db',
      ...args,
    ],
    cwd,
  });
  const code = await hub.run({ process: mock });
  return { code, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

test('node access reports a missing operator route in a plan and never claims confirmation at apply', async () => {
  const plan = await invoke(recipe);
  expect(JSON.parse(plan.stdout)).toMatchObject({
    servers: [{ detail: expect.stringMatching(/operator/u), node: 'node-a', status: 'held' }],
  });
  const apply = await invoke(recipe, '--approve', 'a'.repeat(64), '--approve', 'b'.repeat(64));
  expect(apply.code).not.toBe(0);
  expect(JSON.parse(apply.stdout)).toMatchObject({
    servers: [{ node: 'node-a', status: 'unconfirmed' }],
  });
  const bad = await invoke({ ...recipe, password: 'fixture-unexpected-value' });
  expect(bad.code).not.toBe(0);
  expect(bad.stderr).not.toContain('fixture-unexpected-value');
  expect((await invoke(recipe, '--approve-last-key')).stderr).toContain('--approve');
});
