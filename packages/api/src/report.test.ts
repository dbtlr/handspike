import { describe, expect, test } from 'vite-plus/test';
import { z } from 'zod';

import {
  captureScopeSchema,
  entryDigest,
  maxCaptureScopeFiles,
  maxEntriesPerReport,
  maxPathLength,
  namedCaptureScope,
  reportAnswerSchema,
  reportSchema,
  verifyChain,
} from './report.js';
import type { ReportEntry } from './report.js';

const log = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const instance = '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e';
const attempt = '2d5f9e74-8c5a-4e3a-9f77-4b2b8c3dae6f';

function chain(count: number, first = 1, previous?: string): ReportEntry[] {
  const entries: ReportEntry[] = [];
  let before = previous;
  for (let sequence = first; sequence < first + count; sequence += 1) {
    const body = {
      kind: 'observed' as const,
      occurredAt: '2026-12-02T10:00:00.000Z',
      payload: { data: { n: sequence }, provider: `p${sequence}`, status: 'captured' },
      sequence,
    };
    const digest = entryDigest(before, body);
    entries.push({ ...body, digest });
    before = digest;
  }
  return entries;
}

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    completedAttempts: [attempt],
    entries: chain(2),
    formulas: [{ name: 'brew.formula', version: 1 }],
    instance,
    intervalSeconds: 900,
    log: { createdAt: '2026-12-02T09:00:00.000Z', identity: log, origin: { kind: 'first-start' } },
    versions: { agent: '0.1.0', cli: '0.1.0' },
    ...overrides,
  };
}

describe('entryDigest', () => {
  test('is the same whatever order the payload keys were built in', () => {
    const a = entryDigest(undefined, {
      kind: 'observed',
      occurredAt: '2026-12-02T10:00:00.000Z',
      payload: { provider: 'git', status: 'absent', summary: 'no git' },
      sequence: 1,
    });
    const b = entryDigest(undefined, {
      kind: 'observed',
      occurredAt: '2026-12-02T10:00:00.000Z',
      payload: { provider: 'git', status: 'absent', summary: 'no git' },
      sequence: 1,
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
  });

  test('chains: the same entry after a different predecessor has another digest', () => {
    const body = {
      kind: 'observed' as const,
      occurredAt: '2026-12-02T10:00:00.000Z',
      payload: { provider: 'git', status: 'absent', summary: 'no git' },
      sequence: 2,
    };
    const [first] = chain(1);
    expect(entryDigest(first?.digest, body)).not.toBe(entryDigest('0'.repeat(64), body));
  });
});

describe('verifyChain', () => {
  test('accepts entries whose digests chain from the given predecessor', () => {
    const entries = chain(3);
    expect(verifyChain(undefined, entries)).toBeUndefined();
    const third = entries.at(2)?.digest;
    expect(verifyChain(third, chain(2, 4, third))).toBeUndefined();
  });

  test('names the first entry whose digest is not the computation', () => {
    const entries = chain(3);
    const [one, two, three] = entries;
    if (one === undefined || two === undefined || three === undefined) {
      throw new Error('chain(3) makes three entries');
    }
    const tampered = [one, { ...two, occurredAt: '2026-12-02T10:00:01.000Z' }, three];
    expect(verifyChain(undefined, tampered)).toBe(2);
  });
});

describe('reportSchema', () => {
  test('accepts a report and a first report with no entries and no after', () => {
    expect(reportSchema.safeParse(report()).success).toBe(true);
    expect(reportSchema.safeParse(report({ entries: [] })).success).toBe(true);
  });

  test('refuses a field it does not know, as every request does (ADR-0040)', () => {
    expect(reportSchema.safeParse(report({ extra: true })).success).toBe(false);
    expect(
      reportSchema.safeParse(report({ versions: { agent: '0.1.0', cli: '0.1.0', hub: '0.1.0' } }))
        .success,
    ).toBe(false);
  });

  test('refuses more entries than one report carries', () => {
    expect(
      reportSchema.safeParse(report({ entries: chain(maxEntriesPerReport + 1) })).success,
    ).toBe(false);
    expect(reportSchema.safeParse(report({ entries: chain(maxEntriesPerReport) })).success).toBe(
      true,
    );
  });

  test('refuses entries out of sequence order or with a sequence skipped', () => {
    const [one, two, three] = chain(3);
    expect(reportSchema.safeParse(report({ entries: [one, three] })).success).toBe(false);
    expect(reportSchema.safeParse(report({ entries: [two, one] })).success).toBe(false);
  });

  test('refuses entries that do not start right after `after`', () => {
    const entries = chain(2, 5, 'a'.repeat(64));
    expect(
      reportSchema.safeParse(report({ after: { digest: 'a'.repeat(64), sequence: 4 }, entries }))
        .success,
    ).toBe(true);
    expect(
      reportSchema.safeParse(report({ after: { digest: 'a'.repeat(64), sequence: 3 }, entries }))
        .success,
    ).toBe(false);
  });

  test.each(['__proto__', 'Brew', '1git', '.git', 'packages_brew', 'git ', ''])(
    'refuses an observed entry naming the provider %j, which is not of a provider id’s form',
    (provider) => {
      const body = {
        kind: 'observed' as const,
        occurredAt: '2026-12-02T10:00:00.000Z',
        payload: { provider, status: 'captured' },
        sequence: 1,
      };
      const entry = { ...body, digest: entryDigest(undefined, body) };
      expect(reportSchema.safeParse(report({ entries: [entry] })).success).toBe(false);
    },
  );

  test('refuses an observed entry whose payload names no provider', () => {
    const body = {
      kind: 'observed' as const,
      occurredAt: '2026-12-02T10:00:00.000Z',
      payload: { status: 'captured' },
      sequence: 1,
    };
    const entry = { ...body, digest: entryDigest(undefined, body) };
    expect(reportSchema.safeParse(report({ entries: [entry] })).success).toBe(false);
  });

  test.each([
    ['a year past 9999', '+010000-01-01T00:00:00.000Z'],
    ['a negative year', '-000001-01-01T00:00:00.000Z'],
    ['no milliseconds', '2026-12-02T10:00:00Z'],
    ['a date that does not exist', '2026-02-30T10:00:00.000Z'],
  ])('refuses a time with %s, in an entry and as the log creation', (_why, time) => {
    const [entry] = chain(1);
    expect(
      reportSchema.safeParse(report({ entries: [{ ...entry, occurredAt: time }] })).success,
    ).toBe(false);
    expect(
      reportSchema.safeParse(
        report({ log: { createdAt: time, identity: log, origin: { kind: 'first-start' } } }),
      ).success,
    ).toBe(false);
  });

  test('refuses a payload canonical JSON cannot write, such as one holding -0', () => {
    const [entry] = chain(1);
    const payload = { data: { n: -0 }, provider: 'p1', status: 'captured' };
    expect(reportSchema.safeParse(report({ entries: [{ ...entry, payload }] })).success).toBe(
      false,
    );
  });

  test('takes a CLI whose version the Agent cannot read yet', () => {
    expect(reportSchema.safeParse(report({ versions: { agent: '0.1.0' } })).success).toBe(true);
  });

  test('takes every log origin, including one moved aside after a conflict', () => {
    for (const origin of [
      { kind: 'first-start' },
      { found: 3, kind: 'moved-aside-newer', movedAside: '2026-12-02T09-00-00.000Z' },
      { cause: 'not a database', kind: 'moved-aside-unreadable', movedAside: 'x' },
      { kind: 'moved-aside-conflict', movedAside: 'x' },
    ]) {
      const parsed = reportSchema.safeParse(
        report({ log: { createdAt: '2026-12-02T09:00:00.000Z', identity: log, origin } }),
      );
      expect(parsed.success, JSON.stringify(origin)).toBe(true);
    }
  });
});

describe('reportAnswerSchema', () => {
  test('reads a recorded answer and a conflict, ignoring fields it does not know', () => {
    const recorded = reportAnswerSchema.parse({
      last: { digest: 'b'.repeat(64), sequence: 7 },
      later: 'field',
      log,
      outcome: 'recorded',
    });
    expect(recorded).toEqual({
      last: { digest: 'b'.repeat(64), sequence: 7 },
      log,
      outcome: 'recorded',
    });
    // A field inside `last` that a later Hub adds is ignored too.
    expect(
      reportAnswerSchema.parse({
        last: { digest: 'b'.repeat(64), recordedAt: '2026-12-02T10:00:00.000Z', sequence: 7 },
        log,
        outcome: 'recorded',
      }),
    ).toEqual({ last: { digest: 'b'.repeat(64), sequence: 7 }, log, outcome: 'recorded' });
    expect(reportAnswerSchema.parse({ code: 'log_conflict', log })).toEqual({
      code: 'log_conflict',
      log,
    });
  });
});

const parse = (value: unknown) => captureScopeSchema.safeParse(value).success;
const scoped = (file: string) => parse({ files: [file] });

describe('the Node facts and the capture scope', () => {
  const node = { home: '/home/user', platform: 'linux' };
  const scope = { files: ['~/.zshrc', '~/.gitconfig'] };

  test('a report reads with and without the Node facts', () => {
    expect(reportSchema.parse(report({ node })).node).toEqual(node);
    expect(reportSchema.parse(report()).node).toBeUndefined();
  });

  test('the home folder must be absolute, and the facts refuse unknown fields', () => {
    expect(reportSchema.safeParse(report({ node: { ...node, home: 'user' } })).success).toBe(false);
    expect(reportSchema.safeParse(report({ node: { ...node, extra: 1 } })).success).toBe(false);
    expect(reportSchema.safeParse(report({ node: { ...node, platform: '' } })).success).toBe(false);
  });

  test('the home folder may be the root folder', () => {
    expect(reportSchema.safeParse(report({ node: { ...node, home: '/' } })).success).toBe(true);
  });

  test('a recorded answer reads with and without a capture scope', () => {
    const base = { log, outcome: 'recorded' };
    expect(reportAnswerSchema.parse({ ...base, captureScope: scope })).toEqual({
      ...base,
      captureScope: scope,
    });
    expect(reportAnswerSchema.parse(base)).toEqual(base);
  });

  test('a capture scope ignores a key it does not know', () => {
    const parsed = reportAnswerSchema.parse({
      captureScope: { ...scope, later: true },
      log,
      outcome: 'recorded',
    });
    expect(parsed).toEqual({ captureScope: scope, log, outcome: 'recorded' });
  });

  test('a capture scope keeps to its bounds', () => {
    expect(
      parse({
        files: Array.from({ length: maxCaptureScopeFiles }, (_, n) => `~/f${n}`),
      }),
    ).toBe(true);
    expect(
      parse({
        files: Array.from({ length: maxCaptureScopeFiles + 1 }, (_, n) => `~/f${n}`),
      }),
    ).toBe(false);
    expect(parse({ files: ['x'.repeat(maxPathLength + 1)] })).toBe(false);
    expect(parse({ files: [''] })).toBe(false);
  });

  test('a capture scope refuses a file path the executor path rule refuses', () => {
    expect(scoped('~/../secret')).toBe(false);
    expect(scoped('~/a/../../b')).toBe(false);
    expect(scoped('/etc/../passwd')).toBe(false);
    expect(scoped('.zshrc')).toBe(false);
    expect(scoped('~user/a')).toBe(false);
    expect(scoped('~/a\0b')).toBe(false);
    expect(scoped('~/.config/tmux/tmux.conf')).toBe(true);
    expect(scoped('/etc/hosts')).toBe(true);
  });

  test('a capture scope names each file once', () => {
    expect(captureScopeSchema.safeParse({ files: ['~/a', '~/a'] }).success).toBe(false);
  });

  test('an Agent ignores the workspace root an answer still names', () => {
    const parsed = reportAnswerSchema.parse({
      captureScope: { ...scope, workspaceRoot: '~/work' },
      log,
      outcome: 'recorded',
    });
    expect(parsed).toEqual({ captureScope: scope, log, outcome: 'recorded' });
  });

  test('the capture scope a Hub names reads at an Agent that still requires a workspace root', () => {
    // The capture scope of an Agent from before the workspace root was retired (ADR-0040).
    const earlier = z.object({
      files: z.array(z.string()),
      workspaceRoot: z.string().min(1).max(maxPathLength),
    });
    const named = namedCaptureScope(scope);
    expect(earlier.safeParse(named).success).toBe(true);
    expect(captureScopeSchema.parse(named)).toEqual(scope);
  });
});

test('activity travels in a report, never as a run, an instruction or a credential', () => {
  const entry = chain(1)[0];
  const accepts = (payload: unknown) =>
    reportSchema.safeParse(report({ entries: [{ ...entry, kind: 'activity', payload }] })).success;
  const hold = {
    candidate: '19',
    event: 'held',
    from: ['18.1'],
    reason: 'outside range',
    subject: 'packages.item:apt:tool',
  };
  expect(accepts(hold)).toBe(true);
  expect(accepts({ ...hold, run: attempt })).toBe(false);
  expect(accepts({ ...hold, inputs: {} })).toBe(false);
  expect(accepts({ ...hold, reason: 'TOKEN=plaintext' })).toBe(false);
  expect(accepts({ ...hold, candidate: `hs_cli_${'a'.repeat(43)}` })).toBe(false);
  expect(accepts({ ...hold, from: ['x'.repeat(2048)] })).toBe(false);
});

test('an occurrence carries only structured job evidence with no output or run authority', () => {
  const entry = chain(1)[0];
  const accepts = (payload: unknown) =>
    reportSchema.safeParse(report({ entries: [{ ...entry, kind: 'occurrence', payload }] }))
      .success;
  const missed = {
    event: 'missed',
    installation: 'first',
    name: 'backup',
    scheduledAt: '2026-12-02T10:00:00.000Z',
  };
  expect(accepts(missed)).toBe(true);
  for (const extra of [
    { run: attempt },
    { stdout: 'details' },
    { reason: 'details' },
    { from: ['2'] },
    { event: 'completed' },
  ]) {
    expect(accepts({ ...missed, ...extra })).toBe(false);
  }
});
