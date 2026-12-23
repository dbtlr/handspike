import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { loadProcedure } from '@handspike/engine/fleet/procedures.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { effectiveProcedures } from 'handspike/evals/recipes/procedures.js';
import { beforeEach, expect, test } from 'vite-plus/test';

// The Mimir update of fixtures/mimir-update without its programs: what its files come to on each Node,
// and what its server steps decide in each state a run can find. The steps run as written, in a real folder,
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
/** The operator's word that the new version's writes may go, without which no down restores. */
const mark = `mimir/backups/before-${version}/started`;
const remove = (path: string) => {
  rmSync(join(folder, path));
};
/** Runs one part of a server step with `release` as the declared one, and answers its exit status. */
async function run(step: string, part: 'apply' | 'check' | 'down', release = version) {
  const { stages } = await loadProcedure(checkout, 'update-mimir');
  const steps = 'steps' in stages[0]! ? stages[0].steps : [];
  const body = steps.find(({ name }) => name === step)?.[part];
  if (body === undefined) {
    throw new Error(`${step} has no ${part}`);
  }
  // From a file, because `bash -c` becomes its last command, and a test that cuts the step off there
  // would reach past it.
  put('step', body);
  return Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', 'step'], {
    cwd: folder,
    env: { HOME: folder, PATH: `${folder}/bin:/usr/bin:/bin`, VERSION: release },
  }).exitCode;
}

beforeEach(() => {
  folder = makeScratchDirectory('mimir-update');
  for (const each of ['bin', 'data', 'mimir']) {
    mkdirSync(join(folder, each));
  }
  put('log', '');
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
  'compose logs'*) cat "$HOME/log" ;;
  *'--entrypoint tar'*) test ! -f "$HOME/full" || exit 1; exec tar -czf - -C "$HOME/data" . ;;
  *'--entrypoint sh'*)
    rm -f "$HOME/data/store.sqlite"
    test ! -f "$HOME/full" || exit 1
    exec tar -xzf - -C "$HOME/data" ;;
  'compose up'*)
    test ! -f "$HOME/broken" || { echo 'host: startup refused: a migration failed' > "$HOME/log"; exit 1; }
    test -f "$HOME/data/store.sqlite" || printf empty > "$HOME/data/store.sqlite"
    . "$HOME/mimir/.env"
    printf '"version":"%s"' "$MIMIR_VERSION" > "$HOME/answer"
    test ! -f "$HOME/slow" || exit 1
    test ! -f "$HOME/cut" || kill -KILL "$PPID" ;;
esac
`,
  );
  chmodSync(join(folder, 'bin/curl'), 0o755);
  chmodSync(join(folder, 'bin/docker'), 0o755);
});

test('the update runs steps on the server, then rolls out every client as one use', async () => {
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
  remove(mark);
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

test('no run and no rollback restores a copy once the new version has served', async () => {
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  expect(await run('update', 'apply')).toBe(0);
  put('data/store.sqlite', 'written since');
  serves(undefined);
  // The check fails before any apply. When the attempt is still open, such as after a client failed,
  // the rollback that follows runs the down of the earlier run's update.
  expect(await run('backup', 'check')).toBe(3);
  expect(await run('update', 'down')).not.toBe(0);
  expect(read('data/store.sqlite')).toBe('written since');
  expect(read('mimir/.env')).toBe(`MIMIR_VERSION=${version}\n`);
  // An operator who wants the old data back takes the mark away first.
  remove(mark);
  expect(await run('update', 'down')).toBe(0);
  expect(read('data/store.sqlite')).toBe('current');
});

test('a start that was cut off counts as one that served', async () => {
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  put('cut', '');
  expect(await run('update', 'apply')).not.toBe(0);
  put('data/store.sqlite', 'written since');
  expect(await run('update', 'check')).toBe(0);
  serves(undefined);
  expect(await run('backup', 'check')).toBe(3);
  expect(await run('update', 'down')).not.toBe(0);
  expect(read('data/store.sqlite')).toBe('written since');
});

test('a failed start counts as one that served unless the server refused to start', async () => {
  // The server answers, and may take writes, but too late for the command that waits for it. The
  // refusal in its log is from a start before this one, so it does not count while the server answers.
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  put('slow', '');
  put('log', 'host: startup refused: a migration failed\n');
  expect(await run('update', 'apply')).not.toBe(0);
  put('data/store.sqlite', 'written since');
  expect(await run('update', 'down')).not.toBe(0);
  expect(read('data/store.sqlite')).toBe('written since');
  // A start that ends with no word from the server, such as one Docker could not make.
  remove(mark);
  remove('slow');
  put('log', '');
  put('broken', '');
  put('bin/docker', read('bin/docker').replace(/echo 'host: startup refused[^;]*; /u, ''));
  expect(await run('update', 'apply')).not.toBe(0);
  expect(await run('update', 'down')).not.toBe(0);
  expect(read('data/store.sqlite')).toBe('written since');
});

test('a copy is spent before the old server starts on the data it restored', async () => {
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  put('broken', '');
  expect(await run('update', 'apply')).not.toBe(0);
  expect(await run('update', 'down')).toBe(0);
  remove('broken');
  put('cut', '');
  expect(await run('backup', 'down')).not.toBe(0);
  put('data/store.sqlite', 'written since');
  serves(undefined);
  expect(await run('backup', 'check')).toBe(1);
  expect(await run('backup', 'apply')).not.toBe(0);
  remove('cut');
  expect(await run('backup', 'down')).toBe(0);
  expect(read('data/store.sqlite')).toBe('written since');
  expect(has(`mimir/backups/before-${version}.restored/data.tgz`)).toBe(true);
});

test('no server starts on data that a restore left part way', async () => {
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  put('broken', '');
  expect(await run('update', 'apply')).not.toBe(0);
  put('full', '');
  expect(await run('update', 'down')).not.toBe(0);
  remove('broken');
  remove('full');
  expect(await run('backup', 'check')).toBe(0);
  expect(await run('update', 'apply')).not.toBe(0);
  expect(await run('update', 'check')).toBe(1);
  // Nor when someone starts the old server by hand, for this release or another one.
  for (const release of [version, '0.35.0']) {
    serves('0.33.0');
    // oxlint-disable-next-line eslint/no-await-in-loop -- one release after another.
    expect(await run('backup', 'apply', release)).not.toBe(0);
    serves(undefined);
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
    expect(await run('backup', 'down', release)).not.toBe(0);
    expect(read('answer')).toBe('');
  }
  expect(await run('update', 'down')).toBe(0);
  expect(read('data/store.sqlite')).toBe('current');
});

test('the copy of an earlier update is not restored over a later one', async () => {
  const [older, newer] = ['0.33.0', '0.34.0'];
  put('mimir/.env', 'MIMIR_VERSION=0.32.0\n');
  serves('0.32.0');
  for (const release of [older, newer]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one update after another.
    expect(await run('backup', 'apply', release)).toBe(0);
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
    expect(await run('update', 'apply', release)).toBe(0);
    put('data/store.sqlite', `written on ${release}`);
  }
  expect(await run('update', 'down', older)).not.toBe(0);
  expect(await run('update', 'apply', older)).not.toBe(0);
  expect(read('data/store.sqlite')).toBe(`written on ${newer}`);
  expect(read('mimir/.env')).toBe(`MIMIR_VERSION=${newer}\n`);
});

test('a backup that fails after the server stopped leaves no older copy to trust', async () => {
  copyOf('older');
  put('data/store.sqlite', 'weeks later');
  serves('0.33.0');
  put('full', '');
  expect(await run('backup', 'apply')).not.toBe(0);
  expect(await run('backup', 'check')).toBe(1);
  expect(read('data/store.sqlite')).toBe('weeks later');
});

test('an update changes only the version in the settings of the server', async () => {
  put(
    'mimir/.env',
    'MIMIR_HOSTS=box.example.com\nMIMIR_VERSION=0.33.0\nMIMIR_POSTGRES_PORT=5433\n',
  );
  chmodSync(join(folder, 'mimir/.env'), 0o600);
  serves('0.33.0');
  expect(await run('backup', 'apply')).toBe(0);
  expect(await run('update', 'apply')).toBe(0);
  expect(read('mimir/.env')).toBe(
    `MIMIR_HOSTS=box.example.com\nMIMIR_VERSION=${version}\nMIMIR_POSTGRES_PORT=5433\n`,
  );
  expect(statSync(join(folder, 'mimir/.env')).mode & 0o777).toBe(0o600);
});
