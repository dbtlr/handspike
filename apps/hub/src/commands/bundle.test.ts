import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { bundleDigest } from '@handspike/service/bundle-digest.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

const answer = z.object({ bundle: z.string(), file: z.string().optional(), recipe: z.string() });

test('a recipe and its dependencies give one digest in any folder, and a changed one another', async () => {
  const dir = makeScratchDirectory('bundle');
  const recipes = join(dir, 'fleet/recipes');
  mkdirSync(recipes, { recursive: true });
  mkdirSync(join(dir, 'fleet/node_modules'));
  symlinkSync(
    resolve(import.meta.dirname, '../../node_modules/zod'),
    join(dir, 'fleet/node_modules/zod'),
  );
  writeFileSync(join(recipes, 'sample.ts'), "import {a} from './lib.js'; console.log(a)");
  writeFileSync(join(recipes, 'lib.ts'), "export const a='one'");
  // In a process of its own, because it builds with the program that runs it.
  const run = async (...args: string[]) => {
    const main = resolve(import.meta.dirname, '../main.ts');
    const child = Bun.spawn([process.execPath, main, 'bundle', 'sample', ...args], {
      cwd: dir,
      stderr: 'ignore',
      stdin: 'ignore',
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { code, text };
  };
  const first = await run('--fleet', 'fleet', '--out', 'code.js');
  const { bundle, file } = answer.parse(JSON.parse(first.text));
  expect(bundleDigest(readFileSync(file!, 'utf8'))).toBe(bundle);
  cpSync(join(dir, 'fleet'), join(dir, 'other/place'), { recursive: true });
  const digestOf = async (fleet: string) =>
    answer.parse(JSON.parse((await run('--fleet', fleet)).text)).bundle;
  expect(await digestOf('other/place')).toBe(bundle);
  writeFileSync(join(recipes, 'lib.ts'), "export const a='two'");
  expect(await digestOf('fleet')).not.toBe(bundle);
  // It never replaces a file, and names a recipe that does not build.
  expect((await run('--fleet', 'fleet', '--out', 'code.js')).code).toBe(1);
  expect((await run('--fleet', 'missing')).code).toBe(1);
});
