import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { nodeReporter } from '../apply/fixture.js';
import { openDatabase } from '../database/open.js';

test('node activity reads one Node offline in pages, oldest first within each page', async () => {
  const path = `${makeScratchDirectory('node-activity')}/hub.db`;
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(path);
  try {
    const reporter = nodeReporter(database, node);
    reporter.report({
      extra: ['held', 'hold-changed', 'cleared'].map((event) => ({
        kind: 'activity',
        payload: {
          event,
          reason: event === 'held' ? 'outside range' : 'needs sudo',
          subject: 'packages.item:apt:tool',
        },
      })),
    });
  } finally {
    database.close();
  }
  const read = async (name: string, ...args: string[]) => {
    const mock = mockProcess({ argv: ['node', 'activity', name, '--database', path, ...args] });
    const code = await hub.run({ process: mock });
    expect(code, mock.stderr.text).toBe(0);
    return JSON.parse(mock.stdout.text);
  };
  const page = await read(node, '--limit', '2');
  expect(page).toMatchObject([
    { event: 'hold-changed', node, position: 2, source: 'agent' },
    { event: 'cleared', node, position: 3 },
  ]);
  expect(await read(node, '--before', '2')).toMatchObject([{ event: 'held', position: 1 }]);
  expect(await read('node-b')).toEqual([]);
});
