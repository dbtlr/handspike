import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HostNotFoundError } from '@handspike/engine/fleet/repo.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { composeNode } from './fleet-node.js';

// A Fleet configuration checkout holding `files`, each path relative to its root.
function checkout(files: Record<string, string>): string {
  const dir = makeScratchDirectory('hub-fleet-node');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const nodeA = { 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n' };

test('composes the configuration the checkout declares for a Node', async () => {
  const dir = checkout({ ...nodeA, 'layers/base/files/.zshrc': 'export A=1\n' });
  const composed = await composeNode(dir, 'node-a');
  expect(composed.host.name).toBe('node-a');
  expect(composed.host.os).toBe('debian');
  expect([...composed.files.keys()]).toContain('files/.zshrc');
});

test('a Node the checkout does not declare throws HostNotFoundError', async () => {
  await expect(composeNode(checkout(nodeA), 'node-b')).rejects.toBeInstanceOf(HostNotFoundError);
});
