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

test('brew reads `brew outdated` from its first {, past the report an auto-update prints to stdout before it', async () => {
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
  // `outdated` auto-updates Homebrew first, at most once a day, and the report of what changed goes
  // to stdout ahead of the JSON (`ohai` in brew's update-report.rb).
  const report = '==> Auto-updated Homebrew!\nUpdated 1 tap (owner/tools).\n';
  const [updated] = await capture([brew], context(home(), programs(`${report}${outdatedJson}`)));
  expect(updated).toMatchObject({
    status: 'captured',
    data: { outdated: [{ name: 'jq', current: '1.6', latest: '1.7' }] },
  });
});
