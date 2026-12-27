import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Run } from '@handspike/api/tasks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { runStore } from './run-store.js';

test('a part-written entry is removed, so later entries and the next start stay readable', () => {
  const dir = makeScratchDirectory('store');
  const code = `
import {runStore} from ${JSON.stringify(join(import.meta.dirname, 'run-store.ts'))}
const at='2027-01-10T12:00:00.000Z'
const entry=input=>({account:'user',at,finishedAt:at,id:crypto.randomUUID(),input,kind:'run',node:'node-a',outcome:'verified',quiet:0,revision:'r',steps:[],task:'act',trigger:{kind:'operator'}})
const open=()=>runStore(${JSON.stringify(dir)},{closed:false})
const store=open(), saved=[]
for (const [key,input] of [['one','a'],['two','x'.repeat(20000)],['three','b']]) {
  try { store.save('sample',[[key,entry(input)]]); saved.push(key) } catch (error) { saved.push(error.code) }
}
console.log(JSON.stringify([saved,open().entries('sample').map(e=>e.input)]))`;
  // The shell caps file size, so the second append really writes only part of its line.
  const shell = `trap '' XFSZ; ulimit -f 8; exec "$0" -e "$1"`;
  const result = Bun.spawnSync(['/bin/bash', '-c', shell, process.execPath, code]);
  expect(JSON.parse(result.stdout.toString())).toEqual([
    ['one', 'EFBIG', 'three'],
    ['a', 'b'],
  ]);
});

test('a crash inside an append loses that whole save, never part of it', () => {
  const dir = makeScratchDirectory('batch');
  const at = '2027-01-10T12:00:00.000Z';
  const entry = (task: string): Run => ({
    account: 'user',
    at,
    finishedAt: at,
    id: '00000000-0000-4000-8000-000000000000',
    input: {},
    kind: 'run',
    node: 'node-a',
    outcome: 'skipped',
    quiet: 0,
    revision: 'r',
    steps: [],
    task,
    trigger: { kind: 'operator' },
  });
  const open = () => runStore(dir, { closed: false });
  const tasks = () =>
    open()
      .entries('sample')
      .map((e) => (e.kind === 'run' ? e.task : ''));
  const store = open();
  store.save('sample', [['0', entry('before')]]);
  store.save('sample', [
    ['1', entry('update')],
    ['2', entry('inspect')],
  ]);
  const file = join(dir, 'runs-sample.jsonl');
  const text = readFileSync(file, 'utf8');
  expect(tasks()).toEqual(['before', 'update', 'inspect']);
  writeFileSync(file, text.slice(0, -40));
  expect(tasks()).toEqual(['before']);
});
