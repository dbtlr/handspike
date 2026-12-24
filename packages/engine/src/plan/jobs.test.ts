import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { hostSchema } from '../fleet/schema.js';
import { jobDigest, jobSchema } from '../jobs/schema.js';
import { compose } from '../layers/compose.js';
import { stableJson } from '../settings/values.js';
import { plan } from './index.js';
import { planRun } from './run.js';
import type { Observations } from './types.js';

const sync = jobSchema.parse({
  command: '/bin/sync',
  log: '/var/log/sync.log',
  schedule: { everyMinutes: 15 },
});
const host = hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['ops', 'dev'] });
function setup() {
  const repo = makeScratchDirectory('jobs');
  return {
    read: () => compose(repo, host),
    write(scope: string, job: unknown) {
      const dir = join(repo, 'layers', scope);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'jobs.yaml'), JSON.stringify({ sync: job }));
    },
  };
}
function state(registered?: boolean, session = true, digest = jobDigest(sync)): Observations {
  const rows =
    registered === undefined
      ? []
      : [
          {
            name: 'sync',
            installation: 'abc',
            installedAt: '2026-12-16T01:00:00.000Z',
            schedule: sync.schedule,
            digest,
            registered,
            system: false,
          },
        ];
  return new Map([
    [
      'jobs',
      {
        provider: 'jobs',
        status: 'captured',
        summary: 'jobs',
        data: { zone: 'UTC', session, rows },
      },
    ],
  ]);
}
test('peer tags conflict until the Node replaces the entire job, including its account', async () => {
  const { read, write } = setup();
  write('tag-ops', { ...sync, availability: 'unattended', account: 'root' });
  write('tag-dev', { ...sync, args: ['--help'] });
  await expect(read()).rejects.toThrow(/jobs.sync.*tag-dev.*tag-ops/u);
  write('host-node-a', sync);
  const composed = await read();
  const changes = await plan(composed, state(), ['jobs'], undefined);
  expect(planRun(changes)).toMatchObject([
    {
      id: 'jobs.schedule:sync',
      attended: true,
      inputs: { name: 'sync', job: sync, system: false },
    },
  ]);
  expect(await plan(composed, state(true), ['jobs'], undefined)).toEqual([]);
  expect(await plan(composed, state(false), ['jobs'], undefined)).toMatchObject([
    { action: 'update' },
  ]);
  expect(await plan(composed, state(undefined, false), ['jobs'], undefined)).toMatchObject([
    { hold: expect.stringMatching(/session/u) },
  ]);
});
test('a session job for a named account is held for its declaration, whatever the Node reports', async () => {
  const files = setup();
  files.write('base', { ...sync, account: 'worker' });
  const reason = 'jobs:a named account requires unattended availability';
  expect(await plan(await files.read(), new Map(), ['jobs'], undefined)).toMatchObject([
    { hold: reason },
  ]);
  expect(await plan(await files.read(), state(), ['jobs'], undefined)).toMatchObject([
    { hold: reason },
  ]);
});

test('withdraw only known installations, on an attended apply', async () => {
  const changes = await plan(await setup().read(), state(true), ['jobs'], undefined);
  expect(planRun(changes)).toMatchObject([
    { attended: true, inputs: { name: 'sync', job: null, system: false } },
  ]);
});

test('without a user manager, hold a session removal or conversion but allow a distinct system job', async () => {
  const { write, read } = setup();
  const unattended = { ...sync, availability: 'unattended' as const };
  const removal = await plan(await read(), state(false, false), ['jobs'], undefined);
  expect(removal).toMatchObject([{ action: 'remove', hold: expect.stringMatching(/session/u) }]);
  write('base', unattended);
  const composed = await read();
  composed.jobs!.set('report', unattended);
  const changed = await plan(composed, state(false, false), ['jobs'], undefined);
  expect(changed.find((c) => c.item === 'sync')?.hold).toMatch(/session/u);
  expect(changed.find((c) => c.item === 'report')).toMatchObject({ action: 'install' });
  expect(changed.find((c) => c.item === 'report')?.hold).toBeUndefined();
});

test('an unchanged job needs one attended reinstall to replace a runner without zone history', async () => {
  const { read, write } = setup();
  write('base', sync);
  const repo = await read();
  const legacy = sha256(stableJson(sync));
  const changes = await plan(repo, state(true, true, legacy), ['jobs'], undefined);
  expect(changes).toMatchObject([{ action: 'update' }]);
  expect(planRun(changes)).toMatchObject([{ id: 'jobs.schedule:sync', attended: true }]);
  expect(await plan(repo, state(true), ['jobs'], undefined)).toEqual([]);
});
