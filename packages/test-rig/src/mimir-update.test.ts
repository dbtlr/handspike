import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadProcedure } from '@handspike/engine/fleet/procedures.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { effectiveProcedures } from 'handspike/evals/recipes/procedures.js';
import { beforeEach, expect, test } from 'vite-plus/test';

// The Mimir update of fixtures/mimir-update without its programs: that the Hub can plan it, and what
// its server steps decide in each state a run can find. The steps run as written, in a real folder,
// with a docker and a curl whose answers the test scripts. mimir-update.rig.test.ts runs the same
// files with the real programs.

const checkout = join(import.meta.dirname, '../fixtures/mimir-update');
const version = '0.34.0';
let folder = '';

const put = (path: string, text: string) => {
  writeFileSync(join(folder, path), text);
};
const read = (path: string) => readFileSync(join(folder, path), 'utf8');
const has = (path: string) => existsSync(join(folder, path));
/** The release the server answers with, or none when it does not answer. */
const serves = (release: string | undefined) => {
  put('answer', release === undefined ? '' : `{"status":"ok","version":"${release}"}`);
};
const copyOf = (data: string) => {
  mkdirSync(join(folder, `mimir/backups/before-${version}`), { recursive: true });
  put('data/store.sqlite', data);
  Bun.spawnSync(
    ['tar', '-czf', join(folder, `mimir/backups/before-${version}/data.tgz`), '-C', 'data', '.'],
    { cwd: folder },
  );
  put(`mimir/backups/before-${version}/env`, 'MIMIR_VERSION=0.33.0\n');
};
/** Runs one part of a server step, and answers its exit status. */
async function run(step: string, part: 'apply' | 'check' | 'down') {
  const { stages } = await loadProcedure(checkout, 'update-mimir');
  const steps = 'steps' in stages[0]! ? stages[0].steps : [];
  const body = steps.find(({ name }) => name === step)?.[part];
  if (body === undefined) {
    throw new Error(`${step} has no ${part}`);
  }
  return Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', body], {
    cwd: folder,
    env: { HOME: folder, PATH: `${folder}/bin:/usr/bin:/bin`, VERSION: version },
  }).exitCode;
}

beforeEach(() => {
  folder = makeScratchDirectory('mimir-update');
  for (const each of ['bin', 'data', 'mimir']) {
    mkdirSync(join(folder, each));
  }
  put('mimir/.env', 'MIMIR_VERSION=0.33.0\n');
  put('data/store.sqlite', 'current');
  put('bin/curl', '#!/bin/sh\ntest -s "$HOME/answer" || exit 7\ncat "$HOME/answer"\n');
  // The data folder stands in for the volume, which only `compose run` reads and writes.
  put(
    'bin/docker',
    `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$*" in
  'compose stop') : > "$HOME/answer" ;;
  *'--entrypoint tar'*) test ! -f "$HOME/full" || exit 1; exec tar -czf - -C "$HOME/data" . ;;
  *'--entrypoint sh'*) rm "$HOME/data/store.sqlite" && exec tar -xzf - -C "$HOME/data" ;;
  'compose up'*) . "$HOME/mimir/.env"; printf '"version":"%s"' "$MIMIR_VERSION" > "$HOME/answer" ;;
esac
`,
  );
  chmodSync(join(folder, 'bin/curl'), 0o755);
  chmodSync(join(folder, 'bin/docker'), 0o755);
});

test('the Hub can plan the update: steps on the server, then every client as one use', async () => {
  const { 'update-mimir': procedure } = await effectiveProcedures(checkout);
  expect(procedure).toMatchObject({ inputs: [], onFailure: 'rollback' });
  const [server, clients] = procedure!.stages;
  expect(Object.keys(server!.nodes)).toEqual(['node-a']);
  expect(server!.nodes['node-a']).toMatchObject([
    { action: false, down: false, name: 'image' },
    { action: false, down: true, name: 'backup' },
    { action: false, down: true, name: 'update' },
  ]);
  expect(Object.keys(clients!.nodes).toSorted()).toEqual(['node-b', 'node-c']);
  for (const node of Object.values(clients!.nodes)) {
    expect(node).toMatchObject({ singly: [], together: { length: 3 } });
  }
});

test('a server that already runs the release is neither copied nor stopped', async () => {
  serves(version);
  expect(await run('backup', 'check')).toBe(0);
  expect(await run('update', 'check')).toBe(0);
  expect(has('calls')).toBe(false);
});

test('a server that answers is copied again, over the copy of an earlier run', async () => {
  copyOf('older');
  put('data/store.sqlite', 'current');
  serves('0.33.0');
  expect(await run('backup', 'check')).toBe(2);
  expect(await run('backup', 'apply')).toBe(0);
  expect(await run('backup', 'check')).toBe(0);
  put('data/store.sqlite', 'half migrated');
  expect(await run('update', 'down')).toBe(0);
  expect(read('data/store.sqlite')).toBe('current');
});

test('a copy is kept when an earlier run left the server unable to start', async () => {
  copyOf('good');
  put('data/store.sqlite', 'half migrated');
  serves(undefined);
  expect(await run('backup', 'check')).toBe(0);
  expect(await run('update', 'check')).toBe(1);
});

test('a server that does not answer and has no copy is left alone', async () => {
  serves(undefined);
  expect(await run('backup', 'check')).toBe(1);
  expect(await run('backup', 'apply')).toBe(1);
  expect(has('calls')).toBe(false);
});

test('a copy that fails part way never counts as one, and the server starts again', async () => {
  serves('0.33.0');
  put('full', '');
  expect(await run('backup', 'apply')).not.toBe(0);
  expect(await run('backup', 'check')).toBe(1);
  expect(await run('backup', 'down')).toBe(0);
  expect(await run('backup', 'check')).toBe(2);
});

test('the downs put the data and the release back together, and spend the copy', async () => {
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  expect(await run('update', 'apply')).toBe(0);
  expect(await run('update', 'check')).toBe(0);
  put('data/store.sqlite', 'migrated');
  expect(await run('update', 'down')).toBe(0);
  expect(await run('update', 'check')).toBe(1);
  expect(read('data/store.sqlite')).toBe('current');
  expect(read('mimir/.env')).toBe('MIMIR_VERSION=0.33.0\n');
  expect(await run('backup', 'down')).toBe(0);
  expect(await run('backup', 'check')).toBe(2);
  expect(has(`mimir/backups/before-${version}`)).toBe(false);
  expect(has(`mimir/backups/before-${version}.restored/data.tgz`)).toBe(true);
});

test('a copy that cannot be read is found before the data is removed', async () => {
  copyOf('good');
  put(`mimir/backups/before-${version}/data.tgz`, 'damaged');
  put('data/store.sqlite', 'half migrated');
  expect(await run('update', 'down')).not.toBe(0);
  expect(read('data/store.sqlite')).toBe('half migrated');
});
