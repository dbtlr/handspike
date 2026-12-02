import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import type { Executor, RunOptions } from '../executor.js';
import { createLocalExecutor } from '../local.js';
import { LineQueue } from './memory.js';
import { answerSchema, helloSchema } from './protocol.js';
import { serveExecutor, UnreadableCallError } from './server.js';

/**
 * Serves `executor` on lines the test sends, and keeps every line the server sends. `served`
 * resolves with what the server threw, or undefined once it resolves.
 */
function serving(executor: (signal: AbortSignal) => Executor, lineLimit?: number) {
  const input = new LineQueue();
  const sent: string[] = [];
  const served = (async (): Promise<unknown> => {
    try {
      await serveExecutor({
        version: '1.0.0',
        executor,
        input,
        send: (l) => sent.push(l),
        ...(lineLimit === undefined ? {} : { lineLimit }),
      });
      return undefined;
    } catch (error) {
      return error;
    }
  })();
  const answers = () => sent.slice(1).map((line) => answerSchema.parse(JSON.parse(line)));
  return { input, sent, served, answers };
}

const fileExecutor = (home: string) => () =>
  createLocalExecutor(home, async () => ({ code: 0, stdout: '', stderr: '' }));

/** Waits until `ready` holds, checking after each turn of the event loop. */
async function until(ready: () => boolean): Promise<void> {
  while (!ready()) {
    await nextTurn();
  }
}

describe('the server', () => {
  test('sends hello first, with its version and the home of the executor it serves', async () => {
    const home = makeScratchDirectory('serve');
    const { input, sent, served } = serving(fileExecutor(home));
    input.end();
    expect(await served).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(helloSchema.parse(JSON.parse(sent[0] ?? ''))).toEqual({
      kind: 'hello',
      version: '1.0.0',
      home,
    });
  });

  test('a call with a field the protocol does not know ends the session, and the line is never echoed', async () => {
    const home = makeScratchDirectory('serve');
    const { input, sent, served } = serving(fileExecutor(home));
    input.push(JSON.stringify({ id: 0, method: 'list', path: home, token: 'secret-value' }));
    input.push(JSON.stringify({ id: 1, method: 'list', path: home }));
    const error = await served;
    expect(error).toBeInstanceOf(UnreadableCallError);
    expect(String(error)).not.toContain('secret-value');
    expect(sent).toHaveLength(1);
    expect(sent.join('\n')).not.toContain('secret-value');
  });

  test('a password-like first line before the protocol ends the session and is never echoed', async () => {
    const home = makeScratchDirectory('serve');
    const { input, sent, served } = serving(fileExecutor(home));
    input.push('correct horse battery staple');
    const error = await served;
    expect(error).toBeInstanceOf(UnreadableCallError);
    expect(String(error)).not.toContain('horse');
    expect((error as Error).stack ?? '').not.toContain('horse');
    expect(sent.join('\n')).not.toContain('horse');
  });

  test('a call that reuses the id of one still pending ends the session', async () => {
    const { promise: waiting, resolve: release } = Promise.withResolvers<void>();
    const { input, served, answers } = serving(() =>
      createLocalExecutor('/', async () => {
        await waiting;
        return { code: 0, stdout: '', stderr: '' };
      }),
    );
    input.push(JSON.stringify({ id: 7, method: 'run', program: 'git', args: [] }));
    input.push(JSON.stringify({ id: 7, method: 'run', program: 'git', args: [] }));
    release();
    expect(await served).toBeInstanceOf(UnreadableCallError);
    expect(answers()).toEqual([{ id: 7, ok: true, value: { code: 0, stdout: '', stderr: '' } }]);
  });

  test('calls overlap, and each is answered when it ends', async () => {
    const home = makeScratchDirectory('serve');
    const { promise: waiting, resolve: release } = Promise.withResolvers<void>();
    const { input, served, answers } = serving(() =>
      createLocalExecutor(home, async () => {
        await waiting;
        return { code: 0, stdout: 'late', stderr: '' };
      }),
    );
    input.push(JSON.stringify({ id: 0, method: 'run', program: 'git', args: [] }));
    input.push(JSON.stringify({ id: 1, method: 'list', path: home }));
    await until(() => answers().length === 1);
    expect(answers()).toEqual([{ id: 1, ok: true, value: [] }]);
    release();
    input.end();
    expect(await served).toBeUndefined();
    expect(answers()[1]).toEqual({
      id: 0,
      ok: true,
      value: { code: 0, stdout: 'late', stderr: '' },
    });
  });

  test('when the input ends, it aborts the signal, answers every pending run, and then resolves', async () => {
    const { input, served, answers } = serving((signal) =>
      createLocalExecutor('/', async () => {
        if (!signal.aborted) {
          await once(signal, 'abort');
        }
        return { code: 143, stdout: '', stderr: '' };
      }),
    );
    input.push(JSON.stringify({ id: 0, method: 'run', program: 'sleep', args: ['30'] }));
    input.push(JSON.stringify({ id: 1, method: 'run', program: 'sleep', args: ['30'] }));
    input.end();
    expect(await served).toBeUndefined();
    expect(answers().toSorted((a, b) => a.id - b.id)).toEqual([
      { id: 0, ok: true, value: { code: 143, stdout: '', stderr: '' } },
      { id: 1, ok: true, value: { code: 143, stdout: '', stderr: '' } },
    ]);
  });

  test('a failure keeps its message and its Node.js error code', async () => {
    const home = makeScratchDirectory('serve');
    const { input, served, answers } = serving(fileExecutor(home));
    input.push(JSON.stringify({ id: 0, method: 'writeFile', path: home, content: 'x', mode: 420 }));
    input.push(JSON.stringify({ id: 1, method: 'list', path: 'relative' }));
    input.end();
    expect(await served).toBeUndefined();
    const [first, second] = answers().toSorted((a, b) => a.id - b.id);
    expect(first).toMatchObject({ id: 0, ok: false, error: { code: 'EISDIR' } });
    expect(second).toEqual({
      id: 1,
      ok: false,
      error: { message: expect.stringMatching(/^EINVAL: /) },
    });
  });

  test('bytes travel as base64 both ways', async () => {
    const home = makeScratchDirectory('serve');
    const { input, served, answers } = serving(fileExecutor(home));
    const bytes = Buffer.from([0, 255, 10, 13]).toString('base64');
    input.push(
      JSON.stringify({
        id: 0,
        method: 'writeFile',
        path: `${home}/b`,
        content: { base64: bytes },
        mode: 384,
      }),
    );
    await until(() => answers().length === 1);
    input.push(JSON.stringify({ id: 1, method: 'readFile', path: `${home}/b` }));
    input.end();
    expect(await served).toBeUndefined();
    expect(answers()).toEqual([
      { id: 0, ok: true, value: null },
      { id: 1, ok: true, value: { base64: bytes } },
    ]);
  });

  test('an env name __proto__ reaches the executor as an own variable', async () => {
    const seen: (RunOptions | undefined)[] = [];
    const { input, served } = serving(() =>
      createLocalExecutor('/', async (_program, _args, options) => {
        seen.push(options);
        return { code: 0, stdout: '', stderr: '' };
      }),
    );
    input.push(
      JSON.stringify({
        id: 0,
        method: 'run',
        program: 'env',
        args: [],
        options: {
          env: [
            ['__proto__', 'p'],
            ['A', 'a'],
          ],
        },
      }),
    );
    input.end();
    expect(await served).toBeUndefined();
    const env = seen[0]?.env ?? {};
    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(env, '__proto__')?.value).toBe('p');
    expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
    expect(env.A).toBe('a');
  });

  test('an error answer too large for one message is EFBIG for that call alone', async () => {
    const home = makeScratchDirectory('server');
    const { input, answers, served } = serving(fileExecutor(home), 600);
    // Listing a file fails with an error that names the path, whose quotes JSON escapes again
    // inside the message, so the answer outgrows the call.
    const file = `${home}/${'"'.repeat(250)}`;
    writeFileSync(file, '');
    input.push(JSON.stringify({ id: 1, method: 'list', path: file }));
    input.push(JSON.stringify({ id: 2, method: 'list', path: home }));
    await until(() => answers().length === 2);
    const byId = new Map(answers().map((a) => [a.id, a]));
    expect(byId.get(1)).toMatchObject({ ok: false, error: { code: 'EFBIG' } });
    expect(byId.get(2)).toMatchObject({ ok: true });
    input.end();
    expect(await served).toBeUndefined();
  });
});
