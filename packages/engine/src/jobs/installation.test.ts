import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import { readText } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { childPath } from '../executor/path.js';
import { installationFiles } from './installation.js';

function scratchFile(name: string) {
  const home = makeScratchDirectory('system-job');
  const base = localExecutor(programHost(home), new AbortController().signal);
  const path = childPath(home, name);
  // Drive the actual file helper as this account with sudo standing in, only in scratch.
  const executor: Executor = {
    ...base,
    sudoAuthorized: true,
    run: async (program, args, options) => {
      expect(program).toBe('/usr/bin/sudo');
      expect(args.slice(0, 6)).toEqual(['-k', '-A', '-u', 'root', '--', '/usr/bin/perl']);
      expect(args).toContain(path);
      return await base.run('/usr/bin/perl', args.slice(6), options);
    },
  };
  return { base, path, files: installationFiles(executor, true) };
}

test('system files publish atomically without overwriting an existing definition', async () => {
  const { base, path, files } = scratchFile('unit');
  await files.create(path, 'original');
  expect(await base.stat(path)).toMatchObject({ mode: 0o644 });
  await expect(files.create(path, 'replacement')).rejects.toThrow();
  await expect(files.remove(path, 'modified')).rejects.toThrow();
  expect(await readText(base, path)).toBe('original');
  await files.remove(path, 'original');
  expect(await base.stat(path)).toBeNull();
});

test('the account owns its writable journal while the Agent can still read it', async () => {
  const { base, path, files } = scratchFile('events.jsonl');
  const account = (await base.run('/usr/bin/id', ['-un']))!.stdout.trim();
  await files.create(path, '', { account });
  expect(await base.stat(path)).toMatchObject({ mode: 0o644 });
  expect(await readText(base, path)).toBe('');
});
