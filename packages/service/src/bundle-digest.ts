import { createHash } from 'node:crypto';

/** What a Node approves: the SHA-256 of the exact code that it receives. */
export const bundleDigest = (code: string) => createHash('sha256').update(code).digest('hex');
