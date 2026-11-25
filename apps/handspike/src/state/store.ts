import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import type { CaptureOutcome } from '../capture/types.js';

/** JSON with object keys sorted, so a snapshot's diff shows only real changes. */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      return v.map(sort);
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .toSorted()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

export type CaptureMeta = {
  host: string;
  capturedAt: string;
  handspikeVersion: string;
};

/**
 * Writes one capture to `state/<host>/`: a file per provider, plus `capture.json` with when and how.
 * A failed provider keeps its previous file, so one bad read never erases what was known.
 */
export async function writeCapture(
  repo: string,
  meta: CaptureMeta,
  outcomes: readonly CaptureOutcome[],
): Promise<string[]> {
  const dir = join(repo, 'state', meta.host);
  await mkdir(dir, { recursive: true });
  const written: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'failed') {
      continue;
    }
    const path = join(dir, `${outcome.provider}.json`);
    await writeFile(path, stableJson(outcome));
    written.push(relative(repo, path));
  }
  // A capture of some providers (--only) keeps the last recorded summary of the rest.
  const indexPath = join(dir, 'capture.json');
  const previous = existsSync(indexPath)
    ? ((JSON.parse(await readFile(indexPath, 'utf8')) as { providers?: Record<string, unknown> })
        .providers ?? {})
    : {};
  const summary = {
    ...previous,
    ...Object.fromEntries(
      outcomes.map((o) => [o.provider, { status: o.status, summary: o.summary }]),
    ),
  };
  await writeFile(indexPath, stableJson({ ...meta, providers: summary }));
  return written;
}

/** The last capture recorded for a host, by provider. Empty when the host was never captured. */
export async function readCapture(
  repo: string,
  host: string,
): Promise<{ capturedAt: string | null; outcomes: Map<string, CaptureOutcome> }> {
  const dir = join(repo, 'state', host);
  const metaPath = join(dir, 'capture.json');
  if (!existsSync(metaPath)) {
    return { capturedAt: null, outcomes: new Map() };
  }
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as {
    capturedAt: string;
    providers: Record<string, unknown>;
  };
  const outcomes = new Map<string, CaptureOutcome>();
  for (const provider of Object.keys(meta.providers)) {
    const path = join(dir, `${provider}.json`);
    if (existsSync(path)) {
      outcomes.set(provider, JSON.parse(await readFile(path, 'utf8')) as CaptureOutcome);
    }
  }
  return { capturedAt: meta.capturedAt, outcomes };
}
