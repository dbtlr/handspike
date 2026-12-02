import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { operation } from '../../formula/formula.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import { agentLingering } from './lingering.js';

/** A machine whose `loginctl enable-linger` writes the linger file, as logind does. */
function fixture(enable = true) {
  const root = makeScratchDirectory('lingering');
  const lingerFolder = join(root, 'var/lib/systemd/linger');
  mkdirSync(lingerFolder, { recursive: true });
  const executor = rootedExecutor(root, {
    loginctl: (args) => {
      if (!enable) {
        return fails(1, 'Could not enable linger: Access denied');
      }
      writeFileSync(join(lingerFolder, args.at(-1) ?? ''), '');
      return ok();
    },
  });
  const op = operation(agentLingering, { account: 'user' });
  return { executor, lingerFolder, run: () => runWith(executor, [op], join(root, 'backups')) };
}

test('agent.lingering is a sudo formula named for the account', () => {
  expect(operation(agentLingering, { account: 'user' }).id).toBe('agent.lingering:user');
  expect([agentLingering.privilege, agentLingering.version]).toEqual(['sudo', 1]);
});

test('lingering off is turned on with loginctl', async () => {
  const { executor, run } = fixture();
  expect((await run())[0]?.status).toBe('completed');
  expect(executor.calls).toEqual([['loginctl', 'enable-linger', 'user']]);
});

test('lingering on holds, and nothing runs', async () => {
  const { executor, lingerFolder, run } = fixture();
  writeFileSync(join(lingerFolder, 'user'), '');
  expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([]);
});

test('a loginctl that fails fails the operation with its output', async () => {
  const { run } = fixture(false);
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Access denied');
});

test('anything but a file at the linger path is an unknown shape', async () => {
  const { lingerFolder, run } = fixture();
  mkdirSync(join(lingerFolder, 'user'));
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('does not know this shape');
});
