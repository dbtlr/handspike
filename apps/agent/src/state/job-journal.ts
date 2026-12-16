import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import type { JsonValue } from '@handspike/api/json.js';
import { occurrenceSchema } from '@handspike/engine/jobs/schema.js';

import type { LocalLog } from './log.js';

// Only a speedup. After restart the durable log count locates the first unseen line.
const cursors = new WeakMap<LocalLog, Map<string, { offset: number; count: number }>>();

// The journal is local Agent state. Consume only complete lines, up to 512 per
// check-in, and never follow a replacement link or wait on a pipe.
export async function importJournal(
  log: LocalLog,
  path: string,
  installation: string,
  occurredAt: string,
  signal: AbortSignal,
) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error('Expected a job journal');
    }
    const index = cursors.get(log) ?? new Map<string, { offset: number; count: number }>();
    cursors.set(log, index);
    const count = log.occurrenceCount(installation);
    const saved = index.get(installation);
    let offset = saved?.count === count ? saved.offset : 0;
    let line = offset ? count : 0;
    const bytes = Buffer.alloc(64 * 1024);
    while (offset < info.size && !signal.aborted) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each chunk resumes at the last committed line.
      const { bytesRead } = await file.read(
        bytes,
        0,
        Math.min(bytes.length, info.size - offset),
        offset,
      );
      let begin = 0;
      while (begin < bytesRead) {
        const end = bytes.subarray(0, bytesRead).indexOf(10, begin);
        if (end === -1) {
          break;
        }
        if (signal.aborted) {
          return;
        }
        if (line >= count) {
          const payload = parseLine(bytes.subarray(begin, end));
          const event = occurrenceSchema.safeParse(payload);
          if (!event.success || event.data.installation !== installation) {
            throw new Error('Invalid scheduled job evidence');
          }
          log.append({ kind: 'occurrence', occurredAt, payload });
        }
        line++;
        begin = end + 1;
        if (line >= count) {
          index.set(installation, { count: line, offset: offset + begin });
        }
        if (line - count === 512) {
          return;
        }
      }
      if (begin === 0) {
        if (bytesRead === bytes.length) {
          throw new Error('Oversized scheduled job event');
        }
        break;
      }
      offset += begin;
    }
    if (!signal.aborted && (line < count || offset > info.size)) {
      throw new Error('Scheduled job history lost');
    }
  } finally {
    await file.close();
  }
}

// Never put a parser diagnostic containing journal bytes into a report.
function parseLine(bytes: Uint8Array): JsonValue {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}
