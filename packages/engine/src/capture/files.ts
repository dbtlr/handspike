import { createHash } from 'node:crypto';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** One text file as state records it: present or not, its hash, and its redacted content. */
export type CapturedFile = {
  path: string;
  exists: boolean;
  sha256?: string;
  content?: string;
};

/**
 * A config file the layers own, as the files capture source records it. A file carries its `size`, and
 * its `sha256` and `content` unless it is past the source's bound, when it has only `size`. What
 * is not a file is recorded by `type`: `directory`, `symlink` (with its `linkTarget`, unfollowed),
 * or `other`. A record with no `type` is a file.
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
