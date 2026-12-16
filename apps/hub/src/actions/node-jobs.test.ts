import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { nodeReporter } from '../apply/fixture.js';
import { openDatabase } from '../database/open.js';

test('node jobs reads the last verified installation from the Hub while the Node is disconnected', async () => {
  const path = `${makeScratchDirectory('node-jobs')}/hub.db`;
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(path);
  try {
    const reporter = nodeReporter(database, node);
    reporter.report({
      observed: {
        jobs: {
          data: {
            rows: [
              {
                digest: 'a'.repeat(64),
                installation: 'first',
                installedAt: '2026-10-01T01:00:00.000Z',
                name: 'backup',
                registered: true,
                schedule: { everyMinutes: 60 },
                system: false,
              },
            ],
            session: true,
            zone: 'UTC',
          },
          provider: 'jobs',
          status: 'captured',
        },
      },
    });
    reporter.report({
      observed: { jobs: { data: { rows: [] }, provider: 'jobs', status: 'captured' } },
    });
  } finally {
    database.close();
  }
  const mock = mockProcess({ argv: ['node', 'jobs', node, '--database', path] });
  expect(await hub.run({ process: mock }), mock.stderr.text).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toMatchObject([
    { installation: 'first', mayStillRun: true, name: 'backup', observation: 'unknown' },
  ]);
});

test('node jobs distinguishes a failed first capture from a verified empty schedule', async () => {
  const path = `${makeScratchDirectory('node-jobs')}/hub.db`;
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(path);
  const command = () => mockProcess({ argv: ['node', 'jobs', node, '--database', path] });
  try {
    const reporter = nodeReporter(database, node);
    reporter.report({ observed: { jobs: { provider: 'jobs', status: 'failed' } } });
    const unavailable = command();
    expect(await hub.run({ process: unavailable })).not.toBe(0);
    expect(unavailable.stderr.text).toContain('unknown');
    reporter.report({
      observed: {
        jobs: {
          data: { rows: [], session: true, zone: 'UTC' },
          provider: 'jobs',
          status: 'captured',
        },
      },
    });
    const empty = command();
    expect(await hub.run({ process: empty })).toBe(0);
    expect(JSON.parse(empty.stdout.text)).toEqual([]);
  } finally {
    database.close();
  }
});
