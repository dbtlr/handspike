import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { CliCredentialFile } from '@handspike/service/cli-credential.js';

import { syncFolder, temporarySuffix, writeFileDurably } from './durable.js';

// Removes the temporary files an earlier write of the file at `path` left when it crashed before its
// rename. Each may hold a credential, and nothing else in the folder cleans them up.
function removeLeftoverWrites(path: string): void {
  const prefix = `${basename(path)}${temporarySuffix}`;
  for (const name of readdirSync(dirname(path))) {
    if (name.startsWith(prefix)) {
      unlinkSync(join(dirname(path), name));
    }
  }
}

/**
 * Writes the CLI's credential file (`@handspike/service/cli-credential.js`) at `path` whole with
 * `writeFileDurably`, so it is mode 0600 and a power loss leaves the old file or the new one. A
 * folder it makes on the way is mode 0700, and the folder above the first one it makes is flushed,
 * so the new entry survives a power loss; a folder already there keeps its mode. It first removes
 * what an earlier write that crashed before its rename left beside the file. The file lies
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
  removeLeftoverWrites(path);
  const { credential, hub_origin, node } = file;
  writeFileDurably(
    path,
    `${JSON.stringify({ credential, hub_origin, node }, undefined, 2)}\n`,
    platform,
  );
}
