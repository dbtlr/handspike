import { EX_CONFIG, FatalError } from '@loomcli/core';
import { z } from 'zod';

// The Agent's credential store: `credentials.json` in the state folder. Every version of the Agent
// reads it, and none ever moves it aside (ADR-0040), so its form changes only by adding:
//
// - The file is one JSON object, written as UTF-8. An empty store is `{}`.
// - Each top-level key belongs to the version that added it. A later version may add a key, and may
//   add a key inside an object it added. No version removes, renames, or retypes a key.
// - A reader ignores a key it does not know, and a writer keeps every key it does not know, as it
//   read it. So an Agent put back to an earlier version, which rewrites the file, still hands a
//   later version's keys back when the Hub brings the Agent forward again.
// - The file is mode 0600, written whole to a new file beside it, flushed to the disk, and renamed
//   over the old one, so a power loss leaves the old store or the new one, never half of one.
//
// The store holds no key yet: pairing and authentication fill it.

/**
 * The credential store as this version reads it. It knows no key yet; unknown keys pass through
 * untouched, so `writeCredentials` keeps them.
 */
export const credentialStoreSchema = z.looseObject({});

export type CredentialStore = z.infer<typeof credentialStoreSchema>;

/**
 * The credential store cannot be read: it is not JSON, not an object, or not readable by the
 * Agent's account. The Agent does not start, and does not move the file aside, since every version
 * must read it. The message names the file and says to restore it or pair the Node again.
 */
export class CredentialStoreUnreadableError extends FatalError {
  static override readonly code = 'credential-store-unreadable';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, cause: string) {
    super(
      `The Agent cannot read its credential store ${path}: ${cause}. Restore the file from a backup, or have the Hub pair this Node again.`,
    );
    this.name = 'CredentialStoreUnreadableError';
  }
}

/**
 * Reads the store at `path`. A missing file reads as the empty store `{}` and is not created. Throws
 * `CredentialStoreUnreadableError` for any other file it cannot read as a JSON object.
 */
export function readCredentials(_path: string): CredentialStore {
  throw new Error('not implemented');
}

/**
 * Writes the store at `path` whole, mode 0600, through a new file and a rename, keeping every key the
 * caller passes, those this version does not know included. A caller changes the store by reading
 * it, changing the keys it owns, and writing the result.
 */
export function writeCredentials(_path: string, _store: CredentialStore): void {
  throw new Error('not implemented');
}

/**
 * Makes sure a store exists at `path`: writes `{}` when no file is there, and otherwise sets the
 * file's mode to 0600 and reads it, so an unreadable store stops the Agent at start.
 */
export function ensureCredentials(_path: string): CredentialStore {
  throw new Error('not implemented');
}
