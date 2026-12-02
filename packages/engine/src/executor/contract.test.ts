import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import { describeExecutorContract, localFixture, programHost } from './contract-suite.js';
import type { Subject } from './contract-suite.js';
import { resolvePath } from './executor.js';
import type { RunOptions } from './executor.js';
import { createLocalExecutor, localExecutor, storedName } from './local.js';
import { scriptedExecutor } from './scripted.js';

/** The local executor on a fixture of its own, which closing cancels as a run's signal does. */
async function localSubject(): Promise<Subject> {
  const fixture = localFixture();
  const cancel = new AbortController();
  return {
    ...fixture,
    executor: localExecutor(programHost(fixture.home), cancel.signal),
    close: async () => cancel.abort(),
  };
}

describeExecutorContract('the local executor', localSubject);

// The tests below stay with the local executor. Each group says what it needs that a subject on
// another machine, such as the Hub's SSH executor, cannot offer.

describe('local only: a socket made by node:net in the test process', () => {
  test('a read of a socket rejects, and stat says other', async () => {
    const s = await localSubject();
    await s.dir('x');
    const server = createServer();
    server.listen(s.at('x/s'));
    await once(server, 'listening');
    try {
      await expect(s.executor.readFile(s.at('x/s'))).rejects.toThrow();
      expect((await s.executor.stat(s.at('x/s')))?.type).toBe('other');
    } finally {
      server.close();
    }
  }, 2000);

  test('a physical path of a socket names the socket', async (context) => {
    const s = await localSubject();
    await s.dir('x');
    const server = createServer();
    try {
      server.listen(s.at('x/s'));
      await once(server, 'listening');
    } catch {
      context.skip('no socket can be made here');
    }
    try {
      expect(await s.executor.physicalPath(s.at('x/s'))).toBe(`${realpathSync(s.at('x'))}/s`);
    } finally {
      server.close();
    }
  }, 2000);
});

describe('local only: names that are not valid UTF-8, which the fixture, taking text, cannot seed', () => {
  test('a real path that is not valid UTF-8 rejects, and the folder its text would name is untouched', async (context) => {
    const s = await localSubject();
    // `x/L` links to a folder named `d` and the byte 255. Decoded loosely, its real path reads as
    // the sibling folder named `d` and the replacement character.
    await s.file('x/d\ufffd/f', 'sibling');
    await s.file('x/d\ufffd/a', 'sibling');
    const bad = Buffer.concat([Buffer.from(`${s.at('x')}/`), Buffer.from([100, 255])]);
    try {
      mkdirSync(bad);
    } catch {
      context.skip('the volume refuses a name that is not valid UTF-8');
    }
    writeFileSync(Buffer.concat([bad, Buffer.from('/f')]), 'real');
    writeFileSync(Buffer.concat([bad, Buffer.from('/a')]), 'real');
    symlinkSync(Buffer.from([100, 255]), s.at('x/L'));
    await expect(s.executor.remove(s.at('x/L/f'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.move(s.at('x/L/a'), s.at('x/L/b'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.physicalPath(s.at('x/L/f'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.copy(s.at('x/L/f'), s.at('x/L/g'))).rejects.toThrow('not valid UTF-8');
    expect(await s.executor.list(s.at('x/d\ufffd'))).toEqual(['a', 'f']);
    expect(readFileSync(Buffer.concat([bad, Buffer.from('/f')]), 'utf8')).toBe('real');
    expect(readFileSync(Buffer.concat([bad, Buffer.from('/a')]), 'utf8')).toBe('real');
  });

  test('a list of a folder that holds a name that is not valid UTF-8 rejects', async (context) => {
    const s = await localSubject();
    await s.file('x/fine', '');
    const folder = Buffer.from(`${s.at('x')}/`);
    try {
      writeFileSync(Buffer.concat([folder, Buffer.from([102, 255])]), '');
    } catch {
      context.skip('the volume refuses a name that is not valid UTF-8');
    }
    await expect(s.executor.list(s.at('x'))).rejects.toThrow('not valid UTF-8');
  });
});

describe("local only: an executor made with a home of the test's choosing", () => {
  test('a trailing slash is dropped when the executor is made', () => {
    expect(createLocalExecutor('/home/user/', async () => undefined).home).toBe('/home/user');
    expect(createLocalExecutor('//', async () => undefined).home).toBe('/');
  });

  test.each(['', 'home/user', '~', '/home/../user'])(
    'a home of %j throws when the executor is made',
    (home) => {
      expect(() => createLocalExecutor(home, async () => undefined)).toThrow(/^EINVAL: /);
    },
  );

  test('a home that is a link resolves ~/x under the home as given and names it as the link', async () => {
    const s = await localSubject();
    await s.file('real/x', 'x');
    await s.link('linked', 'real');
    const executor = createLocalExecutor(s.at('linked'), async () => undefined);
    expect(resolvePath(executor, '~/x')).toBe(s.at('linked/x'));
    expect(await executor.physicalPath(executor.home)).toBe(`${realpathSync(s.at(''))}/linked`);
    expect(await executor.physicalPath(executor.home, { follow: true })).toBe(
      realpathSync(s.at('real')),
    );
  });
});

describe('local only: the stored name of a last part, a function of the local executor', () => {
  test.each([
    ['another spelling of the one entry', 'A', '/f', '/f/a', ['a'], 'a'],
    [
      'a spelling the folding of text would not match',
      '\u03c2',
      '/f',
      '/f/\u03a3',
      ['\u03a3'],
      '\u03a3',
    ],
    ['another hard link in the same folder', 'b', '/f', '/f/a', ['a', 'b'], 'b'],
    ['another hard link in another folder', 'b', '/f', '/g/b', ['b'], 'b'],
    ['another hard link in another folder under another name', 'b', '/f', '/g/a', ['b'], 'b'],
    [
      'another hard link in another folder, for a name the folder does not list',
      'B',
      '/f',
      '/g/a',
      ['b'],
      'B',
    ],
  ])(
    'the stored name of a last part is the real path name only for %s',
    (_, given, folder, resolved, listed, expected) => {
      expect(storedName(given, folder, resolved, listed)).toBe(expected);
    },
  );
});

describe('local only: the scripted executor, which runs no program', () => {
  test('an unscripted program resolves undefined, and every call is recorded', async () => {
    const executor = scriptedExecutor(makeScratchDirectory('scripted'), {
      git: () => ({ code: 0, stdout: 'ok', stderr: '' }),
    });
    expect(await executor.run('git', ['status'])).toEqual({ code: 0, stdout: 'ok', stderr: '' });
    expect(await executor.run('brew', ['list'])).toBeUndefined();
    expect(executor.calls).toEqual([
      ['git', 'status'],
      ['brew', 'list'],
    ]);
  });

  test('a name that only an object inherits is not a scripted program', async () => {
    const executor = scriptedExecutor(makeScratchDirectory('scripted'));
    expect(await executor.run('toString', [])).toBeUndefined();
    expect(await executor.run('__proto__', [])).toBeUndefined();
    expect(await executor.run('constructor', [])).toBeUndefined();
  });
});

describe("local only: the run a program would start, which only a recording executor in the test's process shows", () => {
  function recording() {
    const calls: [string, RunOptions | undefined][] = [];
    const executor = createLocalExecutor('/home/user', async (program, _args, options) => {
      calls.push([program, options]);
      return { code: 0, stdout: '', stderr: '' };
    });
    return { executor, calls };
  }

  test('a working folder that fails the rule rejects before the program starts', async () => {
    const { executor, calls } = recording();
    for (const cwd of ['', 'rel', '~/w', '/a/../b']) {
      await expect(executor.run('git', [], { cwd })).rejects.toThrow(/^EINVAL: /);
    }
    expect(calls).toEqual([]);
  });

  test('a working folder reaches the program as the rule gives it', async () => {
    const { executor, calls } = recording();
    await executor.run('git', [], { cwd: '/a//b/', input: 'in' });
    expect(calls).toEqual([['git', { cwd: '/a/b', input: 'in' }]]);
  });

  test('a program with a / goes through the rule, and a bare name does not', async () => {
    const { executor, calls } = recording();
    await expect(executor.run('bin/tool', [])).rejects.toThrow(/^EINVAL: /);
    await expect(executor.run('/opt/../tool', [])).rejects.toThrow(/^EINVAL: /);
    await executor.run('//usr/bin/./git', []);
    await executor.run('git', ['../a']);
    expect(calls.map(([program]) => program)).toEqual(['/usr/bin/git', 'git']);
  });
});

describe("local only: the account's environment, which the test states", () => {
  test('a program sees the account environment, ~/.local/bin first, and the given variables', async () => {
    const home = makeScratchDirectory('run');
    const executor = localExecutor(programHost(home), new AbortController().signal);
    const env = (await executor.run('/usr/bin/env', [], { env: { EXTRA: 'x' } }))?.stdout ?? '';
    expect(env.split('\n')).toEqual(
      expect.arrayContaining(['KEEP=kept', 'EXTRA=x', `PATH=${home}/.local/bin:/usr/bin:/bin`]),
    );
  });

  test('a program sees no PATH entry that does not start with /, from the account or the run', async () => {
    const home = makeScratchDirectory('run');
    const relative = localExecutor(
      programHost(home, '.:bin:/usr/bin'),
      new AbortController().signal,
    );
    const fromAccount = (await relative.run('/usr/bin/env', []))?.stdout ?? '';
    expect(fromAccount.split('\n')).toContain(`PATH=${home}/.local/bin:/usr/bin`);
    const fromRun = (await relative.run('/usr/bin/env', [], { env: { PATH: 'x:/bin' } }))?.stdout;
    expect(fromRun?.split('\n')).toContain(`PATH=${home}/.local/bin:/bin`);
  });
});
