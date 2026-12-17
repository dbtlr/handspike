import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import { localExecutor } from '../executor/local.js';
import { renderRunner } from './runner.js';
import { jobSchema, occurrenceSchema } from './schema.js';

function fixture(
  catchUp: boolean,
  installedMinute = 0,
  zone = 'UTC',
  at?: string[],
  date = '2026-12-16T09:00:00Z',
) {
  const dir = makeScratchDirectory('job-runner');
  const path = (s: string) => join(dir, s);
  const executor = localExecutor(programHost(dir), new AbortController().signal);
  const job = jobSchema.parse({
    command: '/bin/sh',
    args: ['-c', 'echo "$1"; echo diagnostic >&2; exit 23', 'sh', "private $arg ' hello"],
    log: '~/output',
    catchUp,
    schedule: at ? { at } : { everyMinutes: 15 },
  });
  const source = renderRunner({ name: 'sync', system: false, job }, 'abc', dir, dir);
  const start = Date.parse(date) / 1000;
  writeFileSync(path('enabled'), new Date((start + installedMinute * 60) * 1000).toISOString());
  writeFileSync(path('events.jsonl'), '');
  writeFileSync(path('zones'), `0 ${zone}\n`);
  async function invoke(minute: number, finished: number, currentZone: string, finishZone: string) {
    const stub = `BEGIN { my @times = (${start + minute * 60},${start + finished * 60}); *CORE::GLOBAL::time = sub () { if (@times > 1) { return shift @times } $ENV{TZ} = "$ENV{FINISH_ZONE}"; return $times[0] }; }\n`;
    writeFileSync(path('runner.pl'), stub + source);
    return executor.run('/usr/bin/perl', [path('runner.pl')], {
      env: { TZ: currentZone, FINISH_ZONE: finishZone },
    });
  }
  return {
    invoke,
    journal: path('events.jsonl'),
    zones: path('zones'),
    async tick(minute: number, finished = minute, currentZone = zone, finishZone = currentZone) {
      const result = await invoke(minute, finished, currentZone, finishZone);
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

test('a short result write leaves the outcome unknown and later due times can run', async () => {
  const f = fixture(false);
  const [start] = await f.tick(15);
  writeFileSync(f.journal, `${JSON.stringify(start)}\n{"name":"sync"`);
  const recovered = await f.tick(30);
  expect(recovered.map((e) => e.event)).toEqual(['started', 'unknown', 'started', 'failed']);
  expect(recovered[1]?.scheduledAt).toBe(start?.scheduledAt);
  expect(recovered[2]?.scheduledAt).toBe('2026-12-16T09:30:00.000Z');
});

test('a short first write cannot strand an empty journal', async () => {
  const f = fixture(false);
  writeFileSync(f.journal, '{"name":');
  expect((await f.tick(15)).map((e) => e.event)).toEqual(['started', 'failed']);
});

test.each([0, 1, 15])(
  'resume a finished invocation after writing %i of its overlap events',
  async (written) => {
    const f = fixture(true);
    const previous = await f.tick(15, 271);
    const journal = `${previous
      .slice(0, 2 + written)
      .map((e) => JSON.stringify(e))
      .join('\n')}\n`;
    writeFileSync(f.journal, journal);
    const recovered = await f.tick(272);
    expect(recovered).toEqual(previous);
    expect(f.output()).toBe("private $arg ' hello\ndiagnostic\n");
  },
);

test('the scheduler umask applies to job files while the runner log stays private', async () => {
  const home = makeScratchDirectory('job-mode');
  const executor = localExecutor(programHost(home), new AbortController().signal);
  const job = jobSchema.parse({
    command: '/bin/sh',
    args: ['-c', ': > "$HOME/artifact"'],
    log: '~/output',
    schedule: { everyMinutes: 1 },
  });
  writeFileSync(join(home, 'enabled'), '2026-12-16T09:00:00.000Z');
  writeFileSync(join(home, 'events.jsonl'), '');
  writeFileSync(join(home, 'zones'), '0 UTC\n');
  const runner = join(home, 'runner.pl');
  const time = Date.parse('2026-12-16T09:01:00Z') / 1000;
  writeFileSync(
    runner,
    `BEGIN { *CORE::GLOBAL::time = sub () { ${time} }; }\n${renderRunner(
      { name: 'report', job, system: false },
      'first',
      home,
      home,
    )}`,
  );
  const ran = await executor.run('/bin/sh', [
    '-c',
    'umask 022; exec /usr/bin/perl "$1"',
    'sh',
    runner,
  ]);
  expect(ran?.code).toBe(0);
  expect(statSync(join(home, 'output')).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, 'artifact')).mode & 0o777).toBe(0o644);
});

test.each([true, false])(
  'after a reboot with no finish record, catchUp=%s applies only to the next due time',
  async (catchUp) => {
    const f = fixture(catchUp, -1);
    const [started] = await f.tick(0);
    // The durable start survives the reboot, but the result did not reach the journal.
    writeFileSync(f.journal, `${JSON.stringify(started)}\n`);
    const events = await f.tick(22);
    expect(events[1]).toMatchObject({ event: 'unknown', scheduledAt: '2026-12-16T09:00:00.000Z' });
    expect(events.slice(2)).toMatchObject(
      catchUp
        ? [
            {
              event: 'started',
              scheduledAt: '2026-12-16T09:15:00.000Z',
              startedAt: '2026-12-16T09:22:00.000Z',
            },
            { event: 'failed', scheduledAt: '2026-12-16T09:15:00.000Z', exitCode: 23 },
          ]
        : [{ event: 'missed', scheduledAt: '2026-12-16T09:15:00.000Z' }],
    );
    expect(await f.tick(23)).toEqual(events);
    expect(f.output()).toBe("private $arg ' hello\ndiagnostic\n".repeat(catchUp ? 2 : 1));
  },
);

test.each([true, false])(
  'a zone change cannot create a past start or miss with catchUp=%s',
  async (catchUp) => {
    const f = fixture(catchUp, 0, 'America/Los_Angeles', ['10:00']);
    expect(await f.tick(239)).toEqual([]);
    expect(await f.tick(240, 240, 'UTC')).toEqual([]);
    expect(await f.tick(541, 541, 'UTC')).toEqual([]);
    expect(await f.tick(1500, 1500, 'UTC')).toMatchObject([
      { event: 'started', scheduledAt: '2026-12-17T10:00:00.000Z' },
      { event: 'failed' },
    ]);
  },
);

test('the installation clock covers sleep before the first tick and only the latest miss runs', async () => {
  const f = fixture(true, 0, 'America/Los_Angeles', ['09:00', '10:00']);
  const events = await f.tick(600, 600, 'UTC');
  expect(events).toMatchObject([
    { event: 'missed', scheduledAt: '2026-12-16T17:00:00.000Z' },
    {
      event: 'started',
      scheduledAt: '2026-12-16T18:00:00.000Z',
      startedAt: '2026-12-16T19:00:00.000Z',
    },
    { event: 'failed' },
  ]);
  expect(await f.tick(601, 601, 'UTC')).toEqual(events);
});

test('a change at finish applies to the last overlap and survives interrupted reporting', async () => {
  const f = fixture(true, 0, 'America/Los_Angeles', ['10:00', '10:01', '18:02']);
  const events = await f.tick(540, 542, 'America/Los_Angeles', 'UTC');
  expect(events).toMatchObject([
    { event: 'started' },
    { event: 'failed' },
    { event: 'overlap', scheduledAt: '2026-12-16T18:01:00.000Z' },
    { event: 'overlap', scheduledAt: '2026-12-16T18:02:00.000Z' },
  ]);
  writeFileSync(
    f.journal,
    events
      .slice(0, 2)
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(''),
  );
  expect(await f.tick(543)).toEqual(events);
});

test('neither a same-minute finish nor a repeated trigger rewrites a failed start', async () => {
  const f = fixture(true, 0, 'UTC', ['10:00']);
  const events = await f.tick(60, 60, 'UTC', 'America/Los_Angeles');
  expect(events).toMatchObject([{ event: 'started' }, { event: 'failed' }]);
  expect(await f.tick(60, 60, 'America/Los_Angeles')).toEqual(events);
  expect(readFileSync(f.zones, 'utf8')).toBe('0 UTC\n');
  expect(await f.tick(61, 61, 'America/Los_Angeles')).toEqual(events);
  expect(readFileSync(f.zones, 'utf8')).toContain('America/Los_Angeles');
});

test('an interrupted catch-up start closes the minute it ran in', async () => {
  const f = fixture(true, 0, 'UTC', ['09:30', '02:00']);
  const [start] = await f.tick(60);
  writeFileSync(f.journal, `${JSON.stringify(start)}\n`);
  expect(await f.tick(60, 60, 'America/Los_Angeles')).toMatchObject([
    { event: 'started' },
    { event: 'unknown' },
  ]);
  expect(await f.tick(60, 60, 'America/Los_Angeles')).toHaveLength(2);
});

test('daylight saving skips a missing minute and counts a repeated minute only once', async () => {
  const spring = fixture(true, 0, 'America/New_York', ['02:30'], '2026-03-08T05:00:00Z');
  expect(await spring.tick(240)).toEqual([]);
  const fall = fixture(true, 0, 'America/New_York', ['01:30'], '2026-11-01T04:00:00Z');
  expect(await fall.tick(180)).toMatchObject([
    { event: 'started', scheduledAt: '2026-11-01T05:30:00.000Z' },
    { event: 'failed' },
  ]);
});

test('a short zone write cannot drop earlier changes on restart', async () => {
  const f = fixture(true, 0, 'UTC', ['10:00']);
  await f.tick(30, 30, 'America/Los_Angeles');
  writeFileSync(f.zones, '1797426000 Amer', { flag: 'a' });
  expect(await f.tick(240, 240, 'UTC')).toEqual([]);
  expect(await f.tick(245, 245, 'UTC')).toEqual([]);
});

test('a zoneinfo name the Agent cannot read never enters the history', async () => {
  const f = fixture(true);
  const result = await f.invoke(15, 15, 'EST5EDT', 'EST5EDT');
  expect(result?.stderr).toContain('unknown job zone');
  expect(readFileSync(f.zones, 'utf8')).toBe('0 UTC\n');
  expect(await f.tick(16)).toMatchObject([
    { event: 'started', scheduledAt: '2026-12-16T09:15:00.000Z' },
    { event: 'failed' },
  ]);
});
