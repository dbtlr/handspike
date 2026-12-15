import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { Fetch } from '@handspike/api/hub-client.js';
import { buildPath } from '@handspike/api/paths.js';
import type { BinaryName, UpdateBinary } from '@handspike/api/update.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';

import { refuse, stagingFailed, writeWhole } from './call-checks.js';
import type { Refusal } from './call-checks.js';

// The build download of ADR-0054: for an update call that came over the Agent connection, the Agent
// fetches each binary it would stage from the Hub it paired with, `GET buildPath(target, program)`,
// through the `fetch` that accepts only a Hub the pairing's anchor verifies and follows no redirect,
// with its own credential and `Handspike-Version` header. It writes the bytes to disk as they
// arrive, never holding a binary in memory, and then checks the size and the SHA-256 the manifest
// gave.

/** How long a download may bring no bytes before the Agent gives it up as `download_failed`. */
export const downloadIdleMs = 60_000;

/** One binary to download into `file`, which must not exist yet, and its size and hash. */
export type DownloadRequest = {
  readonly program: BinaryName;
  readonly target: string;
  readonly declared: UpdateBinary;
  readonly file: string;
  /** Aborts when the call the download serves is given up, as when its connection closes. */
  readonly signal: AbortSignal;
};

/**
 * Downloads one binary and checks it. Gives `undefined` when `file` holds exactly the declared
 * bytes, or the refusal: `download_failed` for a download that fails, answers anything but 200,
 * ends short, brings no bytes for the idle bound, or is aborted; `hash_mismatch` for more bytes
 * than declared or another hash; `staging_failed` when the file cannot be written. On a refusal,
 * `file` may hold part of the bytes, and the caller removes it. Never rejects.
 */
export type BinaryDownload = (request: DownloadRequest) => Promise<Refusal | undefined>;

export type HubDownloadOptions = {
  /** The Agent's own credential, which the Hub checks on the download. */
  readonly credential: string;
  /** A `fetch` that accepts only the paired Hub and follows no redirect, as `verifiedHub` gives. */
  readonly fetch: Fetch;
  readonly hubOrigin: string;
  /** The Agent's own version, which its `Handspike-Version` header names. */
  readonly version: string;
  /** How long a download may bring no bytes; `downloadIdleMs` when absent. */
  readonly idleMs?: number;
};

/** Downloads binaries from the paired Hub, as `BinaryDownload` says. */
export function hubDownload(options: HubDownloadOptions): BinaryDownload {
  const idleMs = options.idleMs ?? downloadIdleMs;
  const headers = {
    [authorizationHeaderName]: authorizationHeader(options.credential),
    [versionHeader]: formatParty({ program: 'agent', version: options.version }),
  };
  return async ({ declared, file, program, signal, target }) => {
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Restarts the idle bound, as each read does.
    const awake = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idle.abort();
      }, idleMs);
    };
    const stop = AbortSignal.any([signal, idle.signal]);
    const failed = (why: string): Refusal =>
      refuse(
        'download_failed',
        `The Agent could not download the ${program} binary from the Hub: ${why}.`,
      );
    // Why the download stopped when its signal aborted, or `fallback`.
    const why = (fallback: string): string => {
      if (idle.signal.aborted) {
        return `it brought no bytes for ${idleMs / 1000} s`;
      }
      return signal.aborted ? 'the call was given up' : fallback;
    };
    let handle: FileHandle | undefined;
    awake();
    try {
      let response: Response;
      try {
        response = await options.fetch(
          new URL(buildPath(target, program), options.hubOrigin).href,
          {
            headers,
            method: 'GET',
            signal: stop,
          },
        );
      } catch {
        return failed(why('the Agent could not reach the Hub, or the Hub redirected it'));
      }
      if (response.status !== 200 || response.body === null) {
        await response.body?.cancel().catch(() => {});
        return failed(`the Hub answered HTTP ${response.status}`);
      }
      try {
        handle = await open(file, 'wx', 0o600);
      } catch (error) {
        await response.body.cancel().catch(() => {});
        return stagingFailed(program, error);
      }
      return await readInto(handle, response.body, { awake, declared, failed, program, stop, why });
    } finally {
      clearTimeout(timer);
      await handle?.close();
    }
  };
}

// Reads `body` into `handle`, at most `declared.size` bytes, and checks the size and hash.
async function readInto(
  handle: FileHandle,
  body: ReadableStream<Uint8Array>,
  {
    awake,
    declared,
    failed,
    program,
    stop,
    why,
  }: {
    readonly awake: () => void;
    readonly declared: UpdateBinary;
    readonly failed: (why: string) => Refusal;
    readonly program: BinaryName;
    readonly stop: AbortSignal;
    readonly why: (fallback: string) => string;
  },
): Promise<Refusal | undefined> {
  const reader = body.getReader();
  const hash = createHash('sha256');
  const { promise: aborted, resolve: abort } = Promise.withResolvers<'aborted'>();
  const onAbort = (): void => {
    abort('aborted');
  };
  stop.addEventListener('abort', onAbort, { once: true });
  if (stop.aborted) {
    onAbort();
  }
  let length = 0;
  try {
    for (;;) {
      let read: Awaited<ReturnType<typeof reader.read>> | 'aborted';
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the bytes are read in order.
        read = await Promise.race([reader.read(), aborted]);
      } catch {
        return failed(why('the download was cut off'));
      }
      if (read === 'aborted') {
        return failed(why('the download was cut off'));
      }
      if (read.done) {
        break;
      }
      awake();
      const chunk = read.value;
      if (length + chunk.length > declared.size) {
        return mismatch(program);
      }
      length += chunk.length;
      hash.update(chunk);
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the bytes are written in order.
        await writeWhole(handle, chunk);
      } catch (error) {
        return stagingFailed(program, error);
      }
    }
  } finally {
    stop.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
  if (length < declared.size) {
    return failed(`it ended after ${length} of ${declared.size} bytes`);
  }
  return hash.digest('hex') === declared.sha256 ? undefined : mismatch(program);
}

const mismatch = (program: BinaryName): Refusal =>
  refuse('hash_mismatch', `The ${program} binary does not match its size or SHA-256.`);
