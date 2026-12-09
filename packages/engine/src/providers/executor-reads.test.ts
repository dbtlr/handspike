import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { CaptureContext, Provider } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { harnessProvider } from '../harness/adapter.js';
import { antigravity } from '../harness/antigravity.js';
import { claude } from '../harness/claude.js';
import { codex } from '../harness/codex.js';
import { grok } from '../harness/grok.js';
import { opencode } from '../harness/opencode.js';
import { apps } from './apps.js';
import { handspike } from './handspike.js';
import { mise } from './mise.js';
import { shell } from './shell.js';
import { skills } from './skills.js';
import { workspaces } from './workspaces.js';

/**
 * Capture reads a machine through its executor (ADR-0034). Each test here builds two homes with
 * different files: the machine's, which the executor acts on, and a decoy, which the context's
 * `home` names as a host's own would. A provider that reads the decoy through `node:fs` shows it.
 */
function put(home: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content);
  }
}

function machines(
  machineFiles: Record<string, string>,
  decoyFiles: Record<string, string>,
  programs: Record<string, ScriptedProgram> = {},
) {
  const machine = makeScratchDirectory('machine');
  const decoy = makeScratchDirectory('decoy');
  put(machine, machineFiles);
  put(decoy, decoyFiles);
  const executor = scriptedExecutor(machine, programs);
  const ctx: CaptureContext = {
    host: {
      name: 'node-a',
      os: 'darwin',
      roles: [],
      access: 'admin',
      lifecycle: 'long-lived',
      harnesses: ['claude', 'codex', 'grok', 'opencode', 'antigravity'],
      tags: [],
      grants: [],
    },
    home: decoy,
    env: {},
    workspaceRoot: '~/code',
    files: [],
    executor,
    signal: new AbortController().signal,
    run: executor.run,
    memo: (_key, read) => read(),
  };
  return { machine, decoy, ctx };
}

async function dataOf(provider: Provider, ctx: CaptureContext): Promise<unknown> {
  const outcome = await provider.capture(ctx);
  if (outcome.status !== 'captured') {
    throw new Error(`${provider.id} did not capture: ${outcome.summary}`);
  }
  return outcome.data;
}

test('shell reads the machine’s startup files, not the context home’s', async () => {
  const { ctx } = machines(
    { '.zshrc': 'machine\n' },
    { '.zshrc': 'decoy\n', '.bashrc': 'decoy\n' },
  );
  const data = (await dataOf(shell, ctx)) as { files: { path: string; content: string }[] };
  expect(data.files).toMatchObject([{ path: '~/.zshrc', content: 'machine\n' }]);
});

test('handspike hashes the machine’s binary, not the context home’s', async () => {
  const { ctx } = machines(
    { '.local/bin/handspike': 'machine-build' },
    { '.local/bin/handspike': 'decoy-build' },
  );
  expect(await dataOf(handspike, ctx)).toMatchObject({ sha256: sha256('machine-build') });
});

test('mise records the machine’s global config', async () => {
  const { ctx } = machines(
    { '.config/mise/config.toml': 'machine = 1\n' },
    { '.config/mise/config.toml': 'decoy = 1\n' },
    {
      mise: (args) => ({
        code: 0,
        stdout: args[0] === '--version' ? '2026.1.0 x' : '{}',
        stderr: '',
      }),
    },
  );
  expect(await dataOf(mise, ctx)).toMatchObject({
    config: { path: '~/.config/mise/config.toml', content: 'machine = 1\n' },
  });
});

test('skills reads the machine’s lock file and shared folders', async () => {
  const lock = (name: string) => JSON.stringify({ skills: { [name]: { source: 'o/r' } } });
  const { ctx } = machines(
    {
      '.agents/.skill-lock.json': lock('machine-skill'),
      '.agents/skills/machine-skill/SKILL.md': 'x',
    },
    { '.agents/.skill-lock.json': lock('decoy-skill'), '.agents/skills/decoy-skill/SKILL.md': 'x' },
    { npx: () => undefined, bunx: () => undefined, mise: () => undefined },
  );
  expect(await dataOf(skills, ctx)).toMatchObject({
    installed: { 'machine-skill': { source: 'o/r' } },
    folders: ['machine-skill'],
  });
});

test('apps lists the machine’s ~/Applications, not the context home’s', async () => {
  const { ctx } = machines(
    { 'Applications/Machine.app/Contents/_MASReceipt/receipt': 'r' },
    { 'Applications/Decoy.app/Contents/Info.plist': 'x' },
    { plutil: () => ({ code: 1, stdout: '', stderr: '' }), brew: () => undefined },
  );
  const data = (await dataOf(apps, ctx)) as { apps: { path: string; source: string }[] };
  expect(data.apps.filter((a) => a.path.startsWith('~/'))).toMatchObject([
    { path: '~/Applications/Machine.app', source: 'app-store' },
  ]);
});

test('workspaces lists the machine’s workspace folders and their markers', async () => {
  const { ctx } = machines(
    { 'code/machine-app/AGENTS.md': 'x' },
    { 'code/decoy-app/CLAUDE.md': 'x' },
    { git: () => ({ code: 128, stdout: '', stderr: 'not a repository' }) },
  );
  const data = (await dataOf(workspaces, ctx)) as {
    workspaces: { name: string; markers: string[] }[];
  };
  expect(data.workspaces.map((w) => [w.name, w.markers])).toEqual([['machine-app', ['AGENTS.md']]]);
});

test('every harness adapter reads the machine’s tree: settings, instructions, and skills', async () => {
  const layout = (tag: string): Record<string, string> => ({
    '.claude/settings.json': JSON.stringify({ tag }),
    '.claude/CLAUDE.md': tag,
    [`.claude/skills/${tag}-skill/SKILL.md`]: `---\ndescription: ${tag}\n---\n`,
    '.codex/config.toml': `tag = "${tag}"\n`,
    '.codex/AGENTS.md': tag,
    [`.agents/skills/${tag}-shared/SKILL.md`]: 'x',
    '.grok/config.toml': `tag = "${tag}"\n`,
    '.grok/rules/AGENTS.md': tag,
    '.config/opencode/opencode.json': JSON.stringify({ tag }),
    '.config/opencode/AGENTS.md': tag,
    '.gemini/antigravity-cli/settings.json': JSON.stringify({ tag }),
    '.gemini/GEMINI.md': tag,
  });
  const { ctx } = machines(layout('machine'), layout('decoy'));
  for (const adapter of [claude, codex, grok, opencode, antigravity]) {
    const outcome = await harnessProvider(adapter).capture(ctx);
    expect(outcome.status).toBe('captured');
    const data = (
      outcome as {
        data: {
          settings: { values: { tag: string } };
          instructions: { content: string };
          skills: { name: string }[];
        };
      }
    ).data;
    expect(data.settings.values.tag).toBe('machine');
    expect(data.instructions.content).toBe('machine');
    expect(data.skills.map((s) => s.name).filter((n) => n.includes('decoy'))).toEqual([]);
  }
});

test('a harness the machine has not run is absent, whatever the context home holds', async () => {
  const { ctx } = machines({}, { '.claude/settings.json': '{}' });
  expect((await harnessProvider(claude).capture(ctx)).status).toBe('absent');
});

test('a skill folder linked on the machine is followed through the executor', async () => {
  const { machine, ctx } = machines({ '.agents/skills/s/SKILL.md': 'body' }, {});
  mkdirSync(join(machine, '.claude/skills'), { recursive: true });
  symlinkSync(join(machine, '.agents/skills/s'), join(machine, '.claude/skills/s'));
  const outcome = await harnessProvider(claude).capture(ctx);
  const data = (outcome as { data: { skills: { linkTo: string | null }[] } }).data;
  expect(data.skills.map((s) => s.linkTo)).toEqual(['~/.agents/skills/s']);
});
