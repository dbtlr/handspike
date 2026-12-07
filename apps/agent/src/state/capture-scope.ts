import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

import { captureScopeSchema } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';

import { writeFileDurably } from './durable.js';

// The capture scope the Hub last gave the Agent (ADR-0043): `capture-scope.json` in the state
// folder, beside the update record. It holds the scope as `captureScopeSchema` writes it:
//
//   { "files": ["<path>", ...], "workspaceRoot": "<path>" }
//
// A reader ignores any other key and a write writes these two alone. A file that cannot be read or
// is not a capture scope counts as a scope never given, with a warning, and the next write
// replaces it. It never stops the Agent. Every write goes through `writeFileDurably`, under the
// state folder's lock.

/** What `readCaptureScope` found: the scope held, if any, and a warning for a file it could not use. */
export type HeldCaptureScope = {
  readonly scope?: CaptureScope;
  readonly warning?: string;
};

/**
 * Reads the held capture scope. A missing file is a scope never given and carries no warning; a
 * file that is unreadable, not JSON, or not a capture scope is the same with a warning naming it.
 */
export function readCaptureScope(path: string): HeldCaptureScope {
  let text: string;
  try {
    // Without following a link or blocking, and checked on the descriptor, so a FIFO reads as
    // unreadable instead of hanging the start.
    const descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(descriptor).isFile()) {
        return unusable(path, 'it is not a file');
      }
      text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(descriptor));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    return unusable(path, error instanceof Error ? error.message : String(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unusable(path, 'it is not JSON');
  }
  const scope = captureScopeSchema.safeParse(parsed);
  return scope.success ? { scope: scope.data } : unusable(path, 'it is not a capture scope');
}

function unusable(path: string, reason: string): HeldCaptureScope {
  return {
    warning: `The Agent cannot use its capture scope file ${path}, so it captures as if it was never given one: ${reason}.`,
  };
}

/** Writes `scope` whole, replacing the file. Throws when the write fails. */
export function writeCaptureScope(
  path: string,
  scope: CaptureScope,
  platform: NodeJS.Platform,
): void {
  writeFileDurably(
    path,
    JSON.stringify({ files: scope.files, workspaceRoot: scope.workspaceRoot }),
    platform,
  );
}
