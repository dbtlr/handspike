import { chmodSync, readFileSync } from 'node:fs';

import { writeFileDurably } from '@handspike/service/durable.js';
import { z } from 'zod';

// The trust file (ADR-0052): the Hub's second record of its trust count, beside the database and
// never in it, so a database restored from a copy disagrees with it. It holds nothing secret. A
// reader ignores a field it does not know, and a write replaces the file whole, keeping none.

const format = 1;

const trustFileSchema = z.looseObject({
  format: z.literal(format),
  lineage: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  trust_count: z.number().int().nonnegative(),
});

/** The trust count in its lineage, as the database and the trust file each hold it. */
export type TrustMark = {
  readonly lineage: string;
  readonly count: number;
};

/** What a read of the trust file found. A file that cannot be read is a finding, not an error. */
export type TrustFileRead =
  | ({ readonly kind: 'read' } & TrustMark)
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

/** Where the trust file of the database at `databasePath` is kept. */
export const trustFilePath = (databasePath: string): string => `${databasePath}.trust`;

/** Reads the trust file at `path`, setting its mode to 0600 first. */
export function readTrustFile(path: string): TrustFileRead {
  let text: string;
  try {
    chmodSync(path, 0o600);
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  const read = trustFileSchema.safeParse(parsed);
  return read.success
    ? { count: read.data.trust_count, kind: 'read', lineage: read.data.lineage }
    : { kind: 'unreadable' };
}

/**
 * Writes `mark` to `path` whole and durably, with mode 0600. The caller holds the database's
 * write lock, so no other Hub process writes the file at the same moment.
 */
export function writeTrustFile(path: string, mark: TrustMark, platform: NodeJS.Platform): void {
  const text = JSON.stringify({ format, lineage: mark.lineage, trust_count: mark.count });
  writeFileDurably(path, `${text}\n`, platform);
}
