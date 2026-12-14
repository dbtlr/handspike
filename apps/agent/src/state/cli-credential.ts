import { readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { CliCredentialFile } from '@handspike/service/cli-credential.js';
import { temporarySuffix, writeFileDurably } from '@handspike/service/durable.js';

import { securePrivateFolder } from './folder.js';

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

/** What to do when the CLI's credential folder is unsafe. */
const unsafeFolderRemedy =
  "Give the folder to the managed account with mode 0700, then run the Agent's pair again.";

/**
 * Writes the CLI's credential file (`@handspike/service/cli-credential.js`) at `path` whole, with
 * the Hub's trust anchor the CLI verifies the Hub by (ADR-0053), with
 * `writeFileDurably`, so it is mode 0600 and a power loss leaves the old file or the new one. Its
 * folder goes through `securePrivateFolder` first, as the Agent's state folder does: each folder
 * made on the way is mode 0700 and flushed into the folder above it, a folder above it that another
 * account could write is refused, one of `uid`'s own is closed with a warning, and the folder itself
 * must be `uid`'s and is set to mode 0700, so no other account can put another file in its place.
 * The file lies outside the Agent's state folder, in the managed account's `handspike` state
 * folder, where the CLI reads it. Before writing, it removes what an earlier write that crashed
 * before its rename left beside the file.
 */
export function writeCliCredentialFile(
  path: string,
  file: CliCredentialFile,
  {
    platform,
    uid,
    warn,
  }: {
    readonly platform: NodeJS.Platform;
    readonly uid: number;
    readonly warn: (message: string) => void;
  },
): void {
  const folder = securePrivateFolder(dirname(path), uid, platform, warn, unsafeFolderRemedy);
  const target = join(folder, basename(path));
  removeLeftoverWrites(target);
  const { credential, hub_anchor, hub_origin, node } = file;
  writeFileDurably(
    target,
    `${JSON.stringify({ credential, hub_anchor, hub_origin, node }, undefined, 2)}\n`,
    platform,
  );
}
