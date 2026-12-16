import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import { localExecutor } from '../executor/local.js';
import { renderRunner } from './runner.js';
import { jobSchema, occurrenceSchema } from './schema.js';

function fixture(catchUp: boolean) {
  const dir = makeScratchDirectory('job-runner');
  const path = (s: string) => join(dir, s);
  const executor = localExecutor(programHost(dir), new AbortController().signal);
  const job = jobSchema.parse({
    command: '/bin/sh',
    args: ['-c', 'echo "$1"; echo diagnostic >&2; exit 23', 'sh', "private $arg ' hello"],
    log: '~/output',
    catchUp,
    schedule: { everyMinutes: 15 },
  });
  const source = renderRunner({ name: 'sync', system: false, job }, 'abc', dir, dir);
  const start = Date.parse('2026-12-16T09:00:00Z') / 1000;
  writeFileSync(path('enabled'), new Date(start * 1000).toISOString());
  writeFileSync(path('events.jsonl'), '');
  return {
    async tick(minute: number, finished = minute) {
      const stub = `BEGIN { my @times = (${start + minute * 60},${start + finished * 60}); *CORE::GLOBAL::time = sub () { @times > 1 ? shift @times : $times[0] }; }\n`;
      writeFileSync(path('runner.pl'), stub + source);
      const result = await executor.run('/usr/bin/perl', [path('runner.pl')], {
        env: { TZ: 'UTC' },
      });
      expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
      const raw = readFileSync(path('events.jsonl'), 'utf8');
      expect(raw).not.toMatch(/private|diagnostic/u);
      return raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => occurrenceSchema.parse(JSON.parse(line)));
    },
    output: () => readFileSync(path('output'), 'utf8'),
  };
}
test('report missed slots and leave failed output local, with no duplicate starts', async () => {
  const f = fixture(false);
  expect((await f.tick(38)).map((e) => e.event)).toEqual(['missed', 'missed']);
  const result = await f.tick(45);
  expect(result.at(-1)).toMatchObject({
    event: 'failed',
    exitCode: 23,
    scheduledAt: '2026-12-16T09:45:00.000Z',
  });
  expect(await f.tick(45)).toEqual(result);
  expect(f.output()).toBe("private $arg ' hello\ndiagnostic\n");
});
test('catch up once and account for overlaps during execution without queuing', async () => {
  const f = fixture(true);
  const result = await f.tick(38, 62);
  expect(result.map((e) => e.event)).toEqual(['missed', 'started', 'failed', 'overlap', 'overlap']);
  expect(result[1]).toMatchObject({
    scheduledAt: '2026-12-16T09:30:00.000Z',
    startedAt: '2026-12-16T09:38:00.000Z',
  });
  expect(await f.tick(63)).toEqual(result);
});
