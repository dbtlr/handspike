import { createHash } from 'node:crypto';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A declared path and the hash of its original bytes when read in full. */
export type CapturedFile = {
  path: string;
  exists: boolean;
  sha256?: string;
};

/**
 * An existing entry with no `type` is a regular file. A file beyond the capture limits
 * carries only its size. Older observations can also hold `content`, which stays in the
 * state-shift log for replay and plays no part in planning.
 */
export type CapturedOwnedFile = CapturedFile & {
  size?: number;
  type?: 'directory' | 'symlink' | 'other';
  linkTarget?: string;
  /** Hash the raw target before capture rewrites the home in strings. */
  targetHash?: string;
  executable?: boolean;
  mode?: number;
};

/**
 * A drift check the Agent keeps for a file or a link, by its path, with what it checks for: a
 * file's hash and mode, or a link's target. A check the Agent can no longer carry out has neither.
 */
export type CapturedFileCheck = {
  path: string;
  sha256?: string;
  mode?: number | undefined;
  targetHash?: string;
};
