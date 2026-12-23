import { describe, expect, test } from 'vite-plus/test';

import { canonicalJson } from './json.js';
import { reportEntrySchema } from './report.js';
import {
  maxOperationPayloadBytes,
  maxRunOperations,
  mayStillRun,
  operationPayload,
  runPushAnswerSchema,
  runPushSchema,
  runWithdrawAnswerSchema,
  runWithdrawSchema,
} from './run.js';

const run = '3e6a0f85-9d6b-4f4b-8a88-5c3c9d4ebf70';
const log = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const digest = 'a'.repeat(64);

function operation(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attended: false,
    barrier: false,
    formula: 'files.file',
    formulaVersion: 1,
    id,
    inputs: { path: `~/${id}` },
    requires: [],
    ...overrides,
  };
}

function push(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { log, operations: [operation('files.file:~/a')], run, ...overrides };
}

test.each([
  ['scripts.step', true],
  ['packages.item', true],
  ['files.file', false],
  ['files.retire', false],
  ['packages.updates', false],
])('an operation of %s whose outcome is unknown may still run: %s', (formula, expected) => {
  expect(mayStillRun({ formula, outcomeUnknown: true })).toBe(expected);
});

describe('a push', () => {
  test('names the run, the log the Hub holds as current, and its operations', () => {
    expect(runPushSchema.safeParse(push()).success).toBe(true);
  });

  test('refuses a field it does not know, at the top and in an operation', () => {
    expect(runPushSchema.safeParse(push({ stray: 1 })).success).toBe(false);
    expect(
      runPushSchema.safeParse(push({ operations: [operation('x:a', { stray: 1 })] })).success,
    ).toBe(false);
  });

  test('requires every operation to say whether it is attended or a barrier', () => {
    const { attended: _attended, ...rest } = operation('x:a');
    expect(runPushSchema.safeParse(push({ operations: [rest] })).success).toBe(false);
  });

  test('holds at least one operation and at most the bound', () => {
    expect(runPushSchema.safeParse(push({ operations: [] })).success).toBe(false);
    const many = Array.from({ length: maxRunOperations + 1 }, (_, i) => operation(`x:${i}`));
    expect(runPushSchema.safeParse(push({ operations: many })).success).toBe(false);
    expect(
      runPushSchema.safeParse(push({ operations: many.slice(0, maxRunOperations) })).success,
    ).toBe(true);
  });

  test('refuses an operation identity longer than 1 KiB as a JSON string', () => {
    const long = `x:${'é'.repeat(511)}`;
    expect(runPushSchema.safeParse(push({ operations: [operation(long)] })).success).toBe(false);
    // Each control character is six bytes as JSON, so 200 of them are over the bound.
    const escaped = `x:${'\u0001'.repeat(200)}`;
    expect(runPushSchema.safeParse(push({ operations: [operation(escaped)] })).success).toBe(false);
    const fits = `x:${'a'.repeat(1020)}`;
    expect(runPushSchema.safeParse(push({ operations: [operation(fits)] })).success).toBe(true);
  });

  test('refuses two operations with one identity', () => {
    const result = runPushSchema.safeParse(
      push({ operations: [operation('x:a'), operation('x:a')] }),
    );
    expect(result.success).toBe(false);
  });

  test('accepts a requirement the run does not hold, which the runner fails', () => {
    const result = runPushSchema.safeParse(
      push({ operations: [operation('x:a', { requires: ['x:missing'] })] }),
    );
    expect(result.success).toBe(true);
  });

  test('refuses a run or log identity that is not a lower-case UUID', () => {
    expect(runPushSchema.safeParse(push({ run: run.toUpperCase() })).success).toBe(false);
    expect(runPushSchema.safeParse(push({ log: 'node-a' })).success).toBe(false);
  });
});

describe('a withdrawal', () => {
  test('names the run and the log, and nothing else', () => {
    expect(runWithdrawSchema.safeParse({ log, run }).success).toBe(true);
    expect(runWithdrawSchema.safeParse({ log, run, stray: true }).success).toBe(false);
  });
});

describe('the answers', () => {
  const entry = { digest, log, sequence: 7 };

  test('an accepted push names the entry of its acceptance, and ignores fields it does not know', () => {
    const answer = runPushAnswerSchema.parse({ entry, newer: 1, outcome: 'accepted', run });
    expect(answer).toEqual({ entry, outcome: 'accepted', run });
  });

  test('a refusal names its code', () => {
    for (const code of ['log_changed', 'withdrawn', 'too_many_runs']) {
      expect(runPushAnswerSchema.safeParse({ code }).success).toBe(true);
    }
    expect(runPushAnswerSchema.safeParse({ code: 'other' }).success).toBe(false);
  });

  test('a withdrawal answers accepted or withdrawn with an entry, or log_changed', () => {
    expect(runWithdrawAnswerSchema.safeParse({ entry, outcome: 'accepted', run }).success).toBe(
      true,
    );
    expect(runWithdrawAnswerSchema.safeParse({ entry, outcome: 'withdrawn', run }).success).toBe(
      true,
    );
    expect(runWithdrawAnswerSchema.safeParse({ code: 'log_changed' }).success).toBe(true);
    expect(runWithdrawAnswerSchema.safeParse({ code: 'too_many_runs' }).success).toBe(false);
  });
});

const logEntry = (kind: string, payload: unknown) => ({
  digest,
  kind,
  occurredAt: '2026-12-02T10:00:00.000Z',
  payload,
  sequence: 1,
});

describe('the run and operation entries', () => {
  test('a run entry is accepted with its operations, withdrawn, or ended', () => {
    for (const payload of [
      { event: 'accepted', operations: ['x:a'], run },
      { event: 'withdrawn', run },
      { event: 'ended', run },
    ]) {
      expect(reportEntrySchema.safeParse(logEntry('run', payload)).success).toBe(true);
    }
    expect(reportEntrySchema.safeParse(logEntry('run', { event: 'started', run })).success).toBe(
      false,
    );
    expect(reportEntrySchema.safeParse(logEntry('run', { event: 'ended' })).success).toBe(false);
  });

  test('an operation entry is working without detail, or ended with it', () => {
    const ok = [
      { operation: 'x:a', run, status: 'working' },
      { detail: 'set', operation: 'x:a', run, status: 'completed' },
      { detail: 'broke', operation: 'x:a', run, status: 'failed' },
      { detail: 'the Agent stopped', interrupted: true, operation: 'x:a', run, status: 'failed' },
      { detail: 'requires x:b, which failed', operation: 'x:a', run, status: 'skipped' },
    ];
    for (const payload of ok) {
      expect(reportEntrySchema.safeParse(logEntry('operation', payload)).success).toBe(true);
    }
    const bad = [
      { detail: 'x', operation: 'x:a', run, status: 'working' },
      { operation: 'x:a', run, status: 'completed' },
      { detail: 'x', interrupted: true, operation: 'x:a', run, status: 'completed' },
      { detail: 'x', operation: 'x:a', run, status: 'pending' },
    ];
    for (const payload of bad) {
      expect(reportEntrySchema.safeParse(logEntry('operation', payload)).success).toBe(false);
    }
  });
});

describe('operationPayload', () => {
  test('keeps a detail that fits whole', () => {
    expect(operationPayload({ operation: 'x:a', run, status: 'completed' }, 'set')).toEqual({
      detail: 'set',
      operation: 'x:a',
      run,
      status: 'completed',
    });
  });

  test('cuts a detail so the payload, as canonical JSON, stays within the bound, and says how much it cut', () => {
    // Each NUL is six bytes in JSON, so a detail of the bound's length in characters is far over it.
    const detail = '\u0000'.repeat(maxOperationPayloadBytes);
    const payload = operationPayload({ operation: 'x:a', run, status: 'failed' }, detail);
    expect(Buffer.byteLength(canonicalJson(payload))).toBeLessThanOrEqual(maxOperationPayloadBytes);
    expect(payload.detail).toMatch(/… \d+ characters cut$/u);
  });

  test('never splits a character in two', () => {
    const detail = '😀'.repeat(maxOperationPayloadBytes);
    const payload = operationPayload({ operation: 'x:a', run, status: 'failed' }, detail);
    const kept = payload.detail.replace(/… \d+ characters cut$/u, '');
    expect(kept).toMatch(/^(?:😀)+$/u);
  });
});
