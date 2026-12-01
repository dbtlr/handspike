import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { CliCredentialFile } from '@handspike/service/cli-credential.js';

import { syncFolder, writeFileDurably } from './durable.js';

/**
 * Writes the CLI's credential file (`@handspike/service/cli-credential.js`) at `path` whole with
 * `writeFileDurably`, so it is mode 0600 and a power loss leaves the old file or the new one. A
 * folder it makes on the way is mode 0700, and the folder above the first one it makes is flushed,
 * so the new entry survives a power loss; a folder already there keeps its mode. The file lies
 * outside the Agent's state folder, in the managed account's `handspike` state folder, where the
 * CLI reads it.
 */
export function writeCliCredentialFile(
  path: string,
  file: CliCredentialFile,
  platform: NodeJS.Platform,
): void {
  const made = mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  if (made !== undefined) {
    syncFolder(dirname(made), platform);
  }
  const { credential, hub, node } = file;
  writeFileDurably(path, `${JSON.stringify({ credential, hub, node }, undefined, 2)}\n`, platform);
}
