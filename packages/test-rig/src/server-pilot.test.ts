import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { programHost } from '@handspike/engine/executor/contract-suite.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { operation } from '@handspike/engine/formula/formula.js';
import { runOperations } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { scriptStep } from '@handspike/engine/formulas/scripts.js';
import { renderFiles } from '@handspike/engine/plan/files.js';
import { composeNode } from '@handspike/hub/src/fleet-node.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { readAll } from './shipped.js';

const recipe = join(import.meta.dirname, '../fixtures/server-pilot');

async function listen(cwd: string, script: string) {
  const service = Bun.spawn(['node', script, '0'], { cwd, stdout: 'pipe', timeout: 10000 });
  const port = readAll(service.stdout);
  onTestFinished(async () => {
    service.kill();
    await Promise.all([service.exited, port.done]);
  });
  await expect.poll(() => port.text().trim(), { timeout: 3000 }).toMatch(/^\d+$/u);
  return { pid: service.pid, url: `http://127.0.0.1:${port.text().trim()}` };
}

test('the managed account can restore a new sample from the declared backup command', async () => {
  const home = makeScratchDirectory('pilot');
  const { jobs, packages, scripts } = await composeNode(recipe, 'node-a');
  expect(packages?.items).toEqual([]);
  expect(scripts.size).toBe(0);
  const job = jobs!.get('backup')!;
  expect(job.availability).toBe('session');
  expect(job.account).toBeUndefined();
  const folder = join(home, 'pilot');
  mkdirSync(folder);
  const save = (sample: string) => {
    writeFileSync(join(folder, 'sample'), sample);
    const saved = Bun.spawnSync([job.command, ...job.args], {
      cwd: home,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      timeout: 5000,
    });
    expect(saved.exitCode, saved.stderr.toString()).toBe(0);
  };
  save('original');
  save('offline');
  const restore = join(home, 'restore');
  mkdirSync(restore);
  const restored = Bun.spawnSync(['tar', '-xf', join(folder, 'backup.tar')], {
    cwd: restore,
    timeout: 5000,
  });
  expect(restored.exitCode, restored.stderr.toString()).toBe(0);
  expect(readFileSync(join(restore, 'sample'), 'utf8')).toBe('offline');
});

test('the web tag declares the runtime in a recipe and the service step waits for it', async () => {
  const checkout = makeScratchDirectory('pilot');
  cpSync(recipe, checkout, { recursive: true });
  appendFileSync(join(checkout, 'fleet/hosts/node-a.yaml'), 'tags: [web]\n');
  const { packages, placements, scripts } = await composeNode(checkout, 'node-a');
  expect(packages?.items).toMatchObject([{ manager: 'mise', name: 'node', version: '24.11.1' }]);
  expect(scripts.get('pilot.web')?.packagePrerequisites).toEqual(['mise:node']);
  expect(scripts.get('pilot.web')?.inputs.RUNTIME).toBe('24.11.1');
  expect(placements.get('pilot.web')?.requires).toMatchObject([
    { kind: 'package', step: 'mise:node' },
  ]);
});

test('a new release changes the served file and the service check together, without monitoring', async () => {
  const checkout = makeScratchDirectory('pilot');
  cpSync(recipe, checkout, { recursive: true });
  appendFileSync(join(checkout, 'fleet/hosts/node-a.yaml'), 'tags: [web]\n');
  const version = async () => {
    const config = await composeNode(checkout, 'node-a');
    const release = (await renderFiles(config)).find((file) => file.path === '~/pilot/version');
    expect([...config.scripts.keys()]).toEqual(['pilot.web']);
    return { expected: config.scripts.get('pilot.web')?.inputs.RELEASE, text: release?.content };
  };
  expect(await version()).toEqual({ expected: 'v1', text: 'v1\n' });
  writeFileSync(join(checkout, 'layers/base/variables.yaml'), 'release: v2\n');
  expect(await version()).toEqual({ expected: 'v2', text: 'v2\n' });
});

test('the optional step registers once and refuses conflicting monitoring data', async () => {
  const home = makeScratchDirectory('pilot');
  cpSync(recipe, home, { recursive: true });
  appendFileSync(join(home, 'fleet/hosts/node-a.yaml'), 'tags: [web, monitor]\n');
  const config = await composeNode(home, 'node-a');
  const step = config.scripts.get('register')!;
  expect(step?.inputs.ENDPOINT).toEqual({ output: 'endpoint', step: 'pilot.web' });

  const monitor = await listen(home, join(recipe, '../monitor.mjs'));
  const registry = `${monitor.url}/services/pilot`;
  const endpoint = 'http://127.0.0.1:18080';
  const invoke = async (url: string) =>
    runOperations(
      {
        backupDir: join(home, 'backup'),
        executor: localExecutor(programHost(home), new AbortController().signal),
        formulas: builtInFormulas,
        secrets: [],
        starting: async () => {},
      },
      [operation(scriptStep, { ...step, inputs: { ENDPOINT: url, REGISTRY: registry } })],
    );
  expect(await invoke(endpoint)).toMatchObject([{ status: 'completed' }]);
  expect(await invoke(endpoint)).toMatchObject([{ detail: 'already holds', status: 'completed' }]);
  expect(await invoke('http://127.0.0.1:18082')).toMatchObject([
    { detail: expect.stringContaining('check exited 41'), status: 'failed' },
  ]);
  expect(readFileSync(join(home, 'registrations'), 'utf8')).toBe('http://127.0.0.1:18080\n');
});

test('the live version stays at the started release when the file changes', async () => {
  const folder = makeScratchDirectory('pilot');
  cpSync(join(recipe, 'layers/base/files/pilot'), folder, { recursive: true });
  writeFileSync(join(folder, 'version'), 'v1\n');
  const { url, pid } = await listen(folder, 'server.mjs');
  writeFileSync(join(folder, 'version'), 'v2\n');
  expect(await (await fetch(url)).text()).toBe('v1');
  expect(await (await fetch(`${url}/info`)).json()).toMatchObject({
    pid,
    uid: process.getuid!(),
  });
});
