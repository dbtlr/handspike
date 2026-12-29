import { symlinkSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { readStatus } from '@handspike/service/operator.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

// The Hub as an operator starts it: the entry in a process of its own, which starts openssl itself.
// What a child gets as standard input differs by platform and by how it is started, so a stand-in
// for either process would prove nothing here.
function serve(state: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dirname, '../main.ts'),
      'serve',
      '--state',
      state,
      '--listen',
      '127.0.0.1:0',
    ],
    { cwd: state, env, stderr: 'pipe', stdin: 'ignore', stdout: 'ignore' },
  );
  onTestFinished(async () => {
    child.kill('SIGKILL');
    await child.exited;
  });
  return child;
}

// Everything the Hub printed up to the line that says it listens, or all of it when it ended first.
async function startOutput(stderr: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let printed = '';
  for await (const chunk of stderr) {
    printed += decoder.decode(chunk, { stream: true });
    if (/Hub listening at \S+\n/u.test(printed)) {
      break;
    }
  }
  return printed;
}

test('serve makes the identity of a new Hub with nothing but openssl on its PATH', async () => {
  const state = makeScratchDirectory('serve');
  const path = makeScratchDirectory('serve-path');
  symlinkSync(Bun.which('openssl')!, join(path, 'openssl'));
  const child = serve(state, { PATH: path });
  expect(await startOutput(child.stderr)).toContain('Hub listening at https://127.0.0.1:');
  expect(await readStatus(state)).toEqual([]);
});

test('serve finds openssl through a relative folder on its PATH', async () => {
  const state = makeScratchDirectory('serve-relative');
  const path = makeScratchDirectory('serve-relative-path');
  symlinkSync(Bun.which('openssl')!, join(path, 'openssl'));
  const child = serve(state, { PATH: relative(state, path) });
  expect(await startOutput(child.stderr)).toContain('Hub listening at https://127.0.0.1:');
});

test('serve says that openssl did not start when it is not installed', async () => {
  const state = makeScratchDirectory('serve-without-openssl');
  const child = serve(state, { PATH: join(state, 'absent') });
  expect(await startOutput(child.stderr)).toContain(
    "openssl could not make the Hub's trust anchor: it did not start.",
  );
  expect(await child.exited).toBe(69);
});
