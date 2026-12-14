import { canonicalJson } from '@handspike/api/json.js';
import { captureScopeSchema } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { writeFileDurably } from '@handspike/service/durable.js';

import { readStateJson } from './file-system.js';

// The capture scope the Hub last gave the Agent (ADR-0043): `capture-scope.json` in the state
// folder, beside the update record. It holds the scope as `captureScopeSchema` writes it:
//
//   { "files": ["<path>", ...], "keys": [{ "path": "...", "format": "...", "key": ["..."] }] }
//
// Keys are optional. A reader ignores any other field, such as the `workspaceRoot` an earlier Agent wrote, and a write
// keeps only recognized scope fields. A file that cannot be read or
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
  const read = readStateJson(path);
  if (read.kind === 'missing') {
    return {};
  }
  if (read.kind === 'unusable') {
    return unusable(path, read.reason);
  }
  const scope = captureScopeSchema.safeParse(read.value);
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
  writeFileDurably(path, JSON.stringify(captureScopeSchema.parse(scope)), platform);
}

/** The capture scope the Agent holds while it runs, which every capture uses. */
export type CaptureScopeHolder = {
  /** The scope held, or `undefined` for one never given. */
  readonly current: () => CaptureScope | undefined;
  /**
   * Holds `scope` and keeps it in the file, and says whether it differs from the one held. A
   * failed write is a warning; the scope is held in memory all the same.
   */
  readonly adopt: (scope: CaptureScope) => boolean;
};

/**
 * Loads the scope kept at `path`, warning when the file cannot be used, and holds it. Two scopes
 * are the same when their canonical JSON is.
 */
export function holdCaptureScope({
  path,
  platform,
  warn,
}: {
  readonly path: string;
  readonly platform: NodeJS.Platform;
  readonly warn: (message: string) => void;
}): CaptureScopeHolder {
  const loaded = readCaptureScope(path);
  if (loaded.warning !== undefined) {
    warn(loaded.warning);
  }
  let held = loaded.scope;
  return {
    adopt: (scope) => {
      if (held !== undefined && canonicalJson(held) === canonicalJson(scope)) {
        return false;
      }
      held = scope;
      try {
        writeCaptureScope(path, scope, platform);
      } catch (error) {
        warn(
          `The Agent could not keep its capture scope in ${path}, so it uses it until it stops: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return true;
    },
    current: () => held,
  };
}
