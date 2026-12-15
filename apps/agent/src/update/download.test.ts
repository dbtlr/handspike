import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { authorizationHeader, newCredential } from '@handspike/api/credential.js';
import { buildPath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { serveStandInHub } from '../stand-in-hub.js';
import type { StandInHub } from '../stand-in-hub.js';
import { hubDownload } from './download.js';

// The build download of ADR-0054 against a stand-in Hub over real TLS: the Agent fetches each
// binary it would stage from the paired Hub, writes it to disk as it arrives, and checks it.

const credential = newCredential('agent');
const target = 'linux-x64';
const bytes = 'new agent bytes';
const sha256 = (text: string | Uint8Array): string =>
  createHash('sha256').update(text).digest('hex');
const declared = { sha256: sha256(bytes), size: Buffer.byteLength(bytes) };

let scratch = '';
let hub: StandInHub | undefined;
// What the stand-in was asked, with the headers that matter.
let asked: { path: string; authorization: string | null; version: string | null }[] = [];

beforeEach(() => {
  scratch = makeScratchDirectory('update-download');
  asked = [];
});

afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

// Serves `answer` for every request, recording each.
async function standIn(answer: (request: Request) => Response | Promise<Response>) {
  hub = await serveStandInHub({
    handle: async (request) => {
      asked.push({
        authorization: request.headers.get('Authorization'),
        path: new URL(request.url).pathname,
        version: request.headers.get(versionHeader),
      });
      return answer(request);
    },
  });
  return hub;
}

function download(served: StandInHub, idleMs?: number) {
  const peer = verifiedHub(served.origin, served.anchor);
  return hubDownload({
    credential,
    fetch: peer.fetch,
    hubOrigin: served.origin,
    version: '0.6.0',
    ...(idleMs === undefined ? {} : { idleMs }),
  });
}

const file = (): string => join(scratch, 'agent');

// A body that sends `given` and then ends or stalls, as `end` says.
function streamOf(given: readonly string[], end: 'close' | 'stall' = 'close') {
  const chunks = [...given];
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = chunks.shift();
      if (next !== undefined) {
        controller.enqueue(new TextEncoder().encode(next));
        return;
      }
      if (end === 'close') {
        controller.close();
      } else {
        // A wait nothing ends.
        await Promise.withResolvers<void>().promise;
      }
    },
  });
}

test('a binary is fetched from its build path with the Agent credential and version, and written whole', async () => {
  const served = await standIn(() => new Response(bytes));
  const refusal = await download(served)({
    declared,
    file: file(),
    program: 'agent',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toBeUndefined();
  expect(readFileSync(file(), 'utf8')).toBe(bytes);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(asked).toEqual([
    {
      authorization: authorizationHeader(credential),
      path: buildPath(target, 'agent'),
      version: 'agent/0.6.0',
    },
  ]);
});

test.each([
  ['answers 404', () => Response.json({ code: 'not_found' }, { status: 404 })],
  ['answers 500', () => new Response(bytes, { status: 500 })],
  ['ends short', () => new Response(streamOf(['new agent']))],
])('a download that %s is download_failed', async (_name, answer) => {
  const served = await standIn(answer);
  const refusal = await download(served)({
    declared,
    file: file(),
    program: 'agent',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toMatchObject({ kind: 'refused', reason: 'download_failed' });
  expect(refusal?.detail).not.toContain(credential);
});

test('a redirect is not followed, and is download_failed', async () => {
  const served = await standIn((request) =>
    new URL(request.url).pathname === '/elsewhere'
      ? new Response(bytes)
      : new Response(null, { headers: { Location: '/elsewhere' }, status: 302 }),
  );
  const refusal = await download(served)({
    declared,
    file: file(),
    program: 'cli',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toMatchObject({ reason: 'download_failed' });
  expect(asked.map((each) => each.path)).toEqual([buildPath(target, 'cli')]);
});

test('a download that brings no bytes for the idle bound is download_failed', async () => {
  const served = await standIn(() => new Response(streamOf(['new'], 'stall')));
  const refusal = await download(
    served,
    300,
  )({
    declared,
    file: file(),
    program: 'agent',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toMatchObject({ reason: 'download_failed' });
});

test('a binary larger than its declared size is hash_mismatch, and no more than that size is written', async () => {
  const served = await standIn(() => new Response(streamOf([bytes, ' and more'])));
  const refusal = await download(served)({
    declared,
    file: file(),
    program: 'agent',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toMatchObject({ reason: 'hash_mismatch' });
  expect(statSync(file()).size).toBeLessThanOrEqual(declared.size);
});

test('a binary of its declared size with another hash is hash_mismatch', async () => {
  const served = await standIn(() => new Response('NEW AGENT BYTES'));
  const refusal = await download(served)({
    declared,
    file: file(),
    program: 'agent',
    signal: new AbortController().signal,
    target,
  });
  expect(refusal).toMatchObject({ reason: 'hash_mismatch' });
});

test('a download whose signal aborts stops, and is download_failed', async () => {
  const served = await standIn(() => new Response(streamOf(['new'], 'stall')));
  const stop = new AbortController();
  const downloading = download(served)({
    declared,
    file: file(),
    program: 'agent',
    signal: stop.signal,
    target,
  });
  await Bun.sleep(100);
  stop.abort();
  expect(await downloading).toMatchObject({ reason: 'download_failed' });
});
