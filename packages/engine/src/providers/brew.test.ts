import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { capture } from '../capture/run.js';
import type { CaptureContext, RunResult } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { brew } from './brew.js';

type Programs = Record<string, (args: readonly string[]) => RunResult>;

function context(home: string, programs: Programs): CaptureContext {
  const memos = new Map<string, Promise<unknown>>();
  return {
    host: {
      name: 'box',
      os: 'darwin',
      roles: [],
      access: 'admin',
      lifecycle: 'long-lived',
      harnesses: [],
      tags: [],
      grants: [],
    },
    home,
    env: {},
    workspaceRoot: '~/workspaces',
    files: [],
    executor: scriptedExecutor(home),
    signal: new AbortController().signal,
    run: async (command, args) => programs[command]?.(args),
    memo: <T>(key: string, read: () => Promise<T>) => {
      if (!memos.has(key)) {
        memos.set(key, read());
      }
      return memos.get(key) as Promise<T>;
    },
  };
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
const home = () => makeScratchDirectory('home');

test('brew reads `brew outdated` stdout whole, as the formula does, so text before the JSON is not skipped', async () => {
  const info = { formulae: [], casks: [] };
  const outdatedJson = JSON.stringify({
    formulae: [{ name: 'jq', installed_versions: ['1.6'], current_version: '1.7' }],
  });
  const programs = (outdated: string): Programs => ({
    brew: (args) =>
      args[0] === 'info'
        ? ok(JSON.stringify(info))
        : args[0] === 'outdated'
          ? ok(outdated)
          : args[0] === '--prefix'
            ? ok('/opt/homebrew\n')
            : ok('[]'),
  });
  const [clean] = await capture([brew], context(home(), programs(outdatedJson)));
  expect(clean).toMatchObject({
    status: 'captured',
    data: { outdated: [{ name: 'jq', current: '1.6', latest: '1.7' }] },
  });
  // Brew writes progress to stderr, so stdout that is not JSON from its first character is not a shape to guess at.
  const [noisy] = await capture(
    [brew],
    context(home(), programs(`==> Downloading Homebrew API data\n${outdatedJson}`)),
  );
  expect(noisy).toMatchObject({ status: 'failed' });
});
