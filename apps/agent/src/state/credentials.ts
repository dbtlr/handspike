import { readAddOnlyFile, writeAddOnlyFile } from './add-only-file.js';
import type { AddOnlyObject } from './add-only-file.js';

// The Agent's credential store: `credentials.json` in the state folder, an add-only file
// (`./add-only-file.ts`). It holds no key yet: pairing and authentication fill it.

/** The credential store as this version reads it. It knows no key yet, and keeps every key it reads. */
export type CredentialStore = AddOnlyObject;

/** What an unreadable credential store tells the operator to do. */
export const credentialRemedy =
  'Restore the file from a backup, or have the Hub pair this Node again.';

/**
 * Reads the store at `path`. A missing file reads as `{}`. Throws `AddOnlyFileUnreadableError` for a
 * file that is not an add-only object, so an unreadable store stops the Agent at start, before the
 * log is opened or anything is moved aside.
 */
export function readCredentials(path: string): CredentialStore {
  return readAddOnlyFile(path, credentialRemedy);
}

/** Writes the store at `path` whole, keeping every key the caller passes; see `writeAddOnlyFile`. */
export function writeCredentials(
  path: string,
  store: CredentialStore,
  platform: NodeJS.Platform,
): void {
  writeAddOnlyFile(path, store, platform);
}
