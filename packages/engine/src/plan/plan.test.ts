import {
  chmodSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  lstatSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { capture } from '../capture/run.js';
import { files as fileSource, maxFileBytes, maxTotalBytes } from '../capture/sources/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Host } from '../fleet/schema.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from '../formulas/index.js';
import { compose } from '../layers/compose.js';
import { captureScope } from '../layers/root.js';
import { plan } from './index.js';
import { planRun } from './run.js';

const host: Host = {
  name: 'mac',
  os: 'darwin',
  access: 'admin',
  lifecycle: 'long-lived',
  tags: [],
  grants: [],
};

/** The home folder of the Node a test plans for. */
const nodeHome = '/home/user';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('plan');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

test('a host that matches its layers plans no changes', async () => {
  const dir = repo({ 'layers/base/files/.config/tool/config': 'theme = dark\n' });
  const composed = await compose(dir, host);
  const observations = new Map([
    captured('files', {
      files: [
        {
          path: '~/.config/tool/config',
          exists: true,
          sha256: sha256('theme = dark\n'),
          executable: false,
        },
      ],
    }),
  ]);
  expect(await plan(composed, observations, undefined, nodeHome)).toEqual([]);
});

test('files: earlier observations give the same plan without copying their text into it', async () => {
  const wanted = 'export TOKEN=other\n';
  const composed = await compose(repo({ 'layers/base/files/.profile': wanted }), host);
  const file = {
    path: '~/.profile',
    exists: true,
    sha256: sha256('export TOKEN=first\n'),
    mode: 0o600,
  };
  const earlier = { ...file, content: 'export TOKEN=<redacted a7937b64>\n' };
  const from = (entry: typeof file) =>
    plan(composed, new Map([captured('files', { files: [entry] })]), ['files'], nodeHome);
  const changes = await from(earlier);
  expect(changes).toEqual(await from(file));
  expect(changes.map((change) => change.op?.inputs)).toEqual([
    { path: file.path, content: wanted, replaces: file.sha256, replacesMode: file.mode },
  ]);
  expect(await from({ ...earlier, sha256: sha256(wanted) })).toEqual([]);
});

test('files: copies keep their bytes, .toml.yaml data merges across layers, and a matching file plans nothing', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/.config/tmux/tmux.conf': 'set -g mouse on\n',
      'layers/base/files/.config/app/settings.yaml': 'copied: true\n',
      'layers/base/files/.config/starship.toml.yaml':
        'palette: host\npalettes:\n  host: { accent: "#d65d0e", fg: "#fbf1c7" }\n',
      'layers/os-darwin/files/.config/starship.toml.yaml':
        'palettes:\n  host: { accent: "#b16286" }\n',
    }),
    host,
  );
  const tmux = 'set -g mouse on\n';
  const observations = new Map([
    captured('files', {
      files: [{ path: '~/.config/tmux/tmux.conf', exists: true, sha256: sha256(tmux) }],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([
    ['install', '~/.config/app/settings.yaml'],
    ['install', '~/.config/starship.toml'],
  ]);
  expect(changes[0]?.op?.inputs).toMatchObject({ content: 'copied: true\n' });
  const starship = changes[1]?.op?.inputs;
  expect(starship).toMatchObject({ content: expect.stringMatching(/^# Managed by handspike\./) });
  expect(starship).toMatchObject({ content: expect.stringContaining('accent = "#b16286"') });
  expect(starship).toMatchObject({ content: expect.stringContaining('fg = "#fbf1c7"') });
});

test('files: a folder, a link, or a file too long to read at an owned path is reported, not written over', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/.config/a.conf': 'a\n',
      'layers/base/files/.config/b.conf': 'b\n',
      'layers/base/files/.config/c.conf': 'c\n',
    }),
    host,
  );
  const observations = new Map([
    captured('files', {
      files: [
        { path: '~/.config/a.conf', exists: true, type: 'directory' },
        { path: '~/.config/b.conf', exists: true, type: 'symlink', linkTarget: 'elsewhere' },
        { path: '~/.config/c.conf', exists: true, size: 5_000_000 },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    ['missing', '~/.config/a.conf', undefined],
    ['missing', '~/.config/b.conf', undefined],
    ['missing', '~/.config/c.conf', undefined],
  ]);
  expect(changes[0]?.detail).toBe(
    'a directory is at ~/.config/a.conf, not a file; handspike will not replace it',
  );
  expect(changes[1]?.detail).toContain('a link to elsewhere is at ~/.config/b.conf');
  expect(changes[2]?.detail).toContain('5000000 bytes');
});

test('files: a layer file over the bound capture reads is refused, never installed, so it is never left unreadable', async () => {
  const big = `${'a'.repeat(maxFileBytes)}\n`;
  const composed = await compose(repo({ 'layers/base/files/.config/big.conf': big }), host);
  const first = await plan(
    composed,
    new Map([captured('files', { files: [{ path: '~/.config/big.conf', exists: false }] })]),
    ['files'],
    nodeHome,
  );
  expect(first.map((c) => [c.action, c.item, c.op])).toEqual([
    ['missing', '~/.config/big.conf', undefined],
  ]);
  expect(first[0]?.detail).toBe(
    `base/files/.config/big.conf is over the ${maxFileBytes} bytes handspike reads back of one file, so it will not write it`,
  );
});

test('files: a small file capture did not read for its total budget is reported as such, not as too long', async () => {
  const composed = await compose(repo({ 'layers/base/files/z.conf': 'z\n' }), host);
  const changes = await plan(
    composed,
    new Map([captured('files', { files: [{ path: '~/z.conf', exists: true, size: 7 }] })]),
    ['files'],
    nodeHome,
  );
  expect(changes.map((c) => [c.action, c.item, c.detail])).toEqual([
    [
      'missing',
      '~/z.conf',
      `~/z.conf was not read, as capture reads at most ${maxTotalBytes} bytes of the owned files in all; handspike will not replace it`,
    ],
  ]);
});

test('files: a copy that is not UTF-8 text is reported and never written, whatever is on the Node', async () => {
  const dir = repo({ 'layers/base/files/.config/a.conf': 'text\n' });
  // Bytes that are not valid UTF-8, as a compiled tool's are.
  const bytes = Buffer.from([127, 69, 76, 70, 255, 254, 0, 10]);
  mkdirSync(join(dir, 'layers/base/files/.local/bin'), { recursive: true });
  writeFileSync(join(dir, 'layers/base/files/.local/bin/tool'), bytes);
  const composed = await compose(dir, host);
  const text = { path: '~/.config/a.conf', exists: true, sha256: sha256('text\n') };
  for (const tool of [
    { path: '~/.local/bin/tool', exists: false },
    { path: '~/.local/bin/tool', exists: true, sha256: sha256(bytes), executable: false },
    { path: '~/.local/bin/tool', exists: true, sha256: sha256('other'), executable: false },
  ]) {
    const changes = await plan(
      composed,
      new Map([captured('files', { files: [text, tool] })]),
      ['files'],
      nodeHome,
    );
    expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
      ['missing', '~/.local/bin/tool', undefined],
    ]);
    expect(changes[0]?.detail).toContain('is not UTF-8 text');
  }
});

test('files: an executable layer file is written executable, and a copy that lost the bit is updated', async () => {
  const dir = repo({
    'layers/base/files/.local/bin/tool': '#!/bin/sh\n',
    'layers/base/files/.config/plain': 'p\n',
  });
  chmodSync(join(dir, 'layers/base/files/.local/bin/tool'), 0o755);
  const composed = await compose(dir, host);
  const observations = new Map([
    captured('files', {
      files: [
        { path: '~/.config/plain', exists: true, sha256: sha256('p\n'), executable: false },
        {
          path: '~/.local/bin/tool',
          exists: true,
          sha256: sha256('#!/bin/sh\n'),
          executable: false,
        },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op?.inputs])).toEqual([
    [
      'update',
      '~/.local/bin/tool',
      {
        path: '~/.local/bin/tool',
        content: '#!/bin/sh\n',
        replaces: sha256('#!/bin/sh\n'),
        mode: 0o755,
      },
    ],
  ]);
});

test('a narrower scope can change permissions alone or inherit them with new content', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/a': 'base',
      'layers/base/files/b': 'base',
      'layers/base/files.yaml': '"~/b": { mode: "0640" }',
      'layers/host-mac/files/b': 'local',
      'layers/host-mac/files.yaml': '"~/a": { mode: "0600" }',
    }),
    host,
  );
  const observations = new Map([
    captured('files', {
      files: [{ path: '~/a', exists: true, sha256: sha256('base'), mode: 0o644 }],
    }),
  ]);
  const changes = await plan(composed, observations, undefined, nodeHome);
  expect(changes.map((c) => c.op?.inputs)).toMatchObject([
    { path: '~/a', content: 'base', mode: 0o600 },
    { path: '~/b', content: 'local', mode: 0o640 },
  ]);
  expect(changes[0]?.detail).toContain('0600');
});

test('a link or absence resets rendered data and permissions before the next file', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/a.json.yaml': 'discard: true',
      'layers/base/files/b.json.yaml': 'discard: true',
      'layers/base/files.yaml': '"~/a.json": { mode: "0600" }',
      'layers/os-darwin/files.yaml': '"~/a.json": {link: "/opt/a"}\n"~/b.json": {state: absent}',
      'layers/host-mac/files/a.json.yaml': 'keep: true',
      'layers/host-mac/files/b.json': 'plain',
    }),
    host,
  );
  const changes = await plan(composed, new Map(), undefined, nodeHome);
  expect(changes.map((c) => c.op?.inputs)).toMatchObject([
    { content: '{\n  "keep": true\n}\n' },
    { content: 'plain' },
  ]);
  expect(changes[0]?.op?.inputs).not.toHaveProperty('mode');
});

test('a plan converts files and links with backups, and a second plan is empty', async () => {
  const dir = repo({ a: 'original', target: 'untouched' });
  symlinkSync('target', join(dir, 'b'));
  const composed = await compose(
    repo({
      'layers/base/files.yaml': '"~/a": {link: "~/missing"}\n"~/b": {mode: "0600"}',
      'layers/base/files/b': 'replacement',
    }),
    host,
  );
  expect(captureScope(composed).files).toEqual(['~/a', '~/b']);
  const executor = scriptedExecutor(dir);
  async function planFromDisk() {
    const outcomes = await capture([fileSource], {
      host,
      home: dir,
      env: {},
      executor,
      files: captureScope(composed).files ?? [],
      run: executor.run,
      signal: new AbortController().signal,
      memo: (_key, read) => read(),
    });
    expect(outcomes[0]?.status).toBe('captured');
    return plan(
      composed,
      new Map(outcomes.map((outcome) => [outcome.provider, outcome])),
      undefined,
      dir,
    );
  }
  const changes = await planFromDisk();
  expect(changes.map((c) => c.action)).toEqual(['convert', 'convert']);
  const results = await runOperations(
    {
      executor: scriptedExecutor(dir),
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    planRun(changes),
  );
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(readlinkSync(join(dir, 'a'))).toBe(join(dir, 'missing'));
  expect(readFileSync(join(dir, 'b'), 'utf8')).toBe('replacement');
  expect(lstatSync(join(dir, 'b')).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, 'target'), 'utf8')).toBe('untouched');
  expect(readFileSync(join(dir, 'backups/home/a'), 'utf8')).toBe('original');
  expect(readlinkSync(join(dir, 'backups/home/b'))).toBe('target');
  expect(await planFromDisk()).toEqual([]);
});

test('absence backs up a dangling link and refuses a path changed since capture', async () => {
  const dir = repo({ changed: 'manual' });
  symlinkSync('/missing', join(dir, 'old'));
  const composed = await compose(
    repo({
      'layers/base/files.yaml':
        '"~/old": {state: absent}\n"~/changed": {state: absent}\n"~/gone": {state: absent}',
    }),
    host,
  );
  const current = new Map([
    captured('files', {
      files: [
        { path: '~/old', exists: true, type: 'symlink', targetHash: sha256('/missing') },
        { path: '~/changed', exists: true, sha256: sha256('initial') },
        { path: '~/gone', exists: false },
      ],
    }),
  ]);
  const changes = await plan(composed, current, undefined, dir);
  expect(changes.map((c) => c.action)).toEqual(['remove', 'remove']);
  const results = await runOperations(
    {
      executor: scriptedExecutor(dir),
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    planRun(changes),
  );
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
  expect(readFileSync(join(dir, 'changed'), 'utf8')).toBe('manual');
  expect(lstatSync(join(dir, 'old'), { throwIfNoEntry: false })).toBeUndefined();
  expect(readlinkSync(join(dir, 'backups/home/old'))).toBe('/missing');
});

test('a link retargeted between capture and apply survives until a fresh plan', async () => {
  const dir = repo({});
  symlinkSync('/manual', join(dir, 'entry'));
  const composed = await compose(
    repo({ 'layers/base/files.yaml': '"~/entry": {link: "/opt/target"}' }),
    host,
  );
  const executor = scriptedExecutor(dir);
  async function applyFrom(target: string) {
    const observed = new Map([
      captured('files', {
        files: [{ path: '~/entry', type: 'symlink', exists: true, targetHash: sha256(target) }],
      }),
    ]);
    const changes = await plan(composed, observed, undefined, dir);
    return runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      planRun(changes),
    );
  }
  expect(await applyFrom('/initial')).toMatchObject([
    { status: 'failed', detail: expect.stringContaining('changed since the plan') },
  ]);
  expect(readlinkSync(join(dir, 'entry'))).toBe('/manual');
  expect(await applyFrom('/manual')).toMatchObject([{ status: 'completed' }]);
  expect(readlinkSync(join(dir, 'entry'))).toBe('/opt/target');
  expect(readlinkSync(join(dir, 'backups/home/entry'))).toBe('/manual');
  expect(await applyFrom('/opt/target')).toEqual([]);
});

test('files: templates inherit independently of sources and modes, links and absence reset them', async () => {
  const dir = repo({
    'layers/base/variables.yaml': 'enabled: false\nmode: "0600"\ntarget: "~/data/./current"',
    'layers/base/files/script': `echo "\${HOME}"`,
    'layers/base/files/version': `\${missing}`,
    'layers/base/files/reset': `\${enabled}`,
    'layers/base/files/plain': `\${missing}`,
    'layers/base/files.yaml': [
      `"~/version": {template: true, mode: "\${mode}"}`,
      '"~/plain": {template: true}',
      '"~/reset": {template: true}',
      `"~/ref": {link: "\${target}"}`,
    ].join('\n'),
    'layers/os-darwin/files.yaml': '"~/reset": {state: absent}',
    'layers/host-mac/files.yaml': '"~/plain": {template: false}\n"~/script": {mode: "0640"}',
    'layers/host-mac/files/version': `\${enabled} $\${HOME}`,
    'layers/host-mac/files/reset': `\${HOME}`,
  });
  const composed = await compose(dir, host);
  const changes = await plan(composed, new Map(), ['files'], nodeHome);
  expect(changes.map((change) => change.op?.inputs)).toMatchObject([
    { path: '~/plain', content: `\${missing}` },
    { path: '~/ref', target: '~/data/current' },
    { path: '~/reset', content: `\${HOME}` },
    { path: '~/script', content: `echo "\${HOME}"`, mode: 0o640 },
    { path: '~/version', content: `false \${HOME}`, mode: 0o600 },
  ]);
  expect(composed.origins).toContainEqual({ path: ['~/version', 'template'], scopes: ['base'] });
  expect(composed.origins).toContainEqual({ path: ['~/version', 'content'], scopes: ['host-mac'] });
});

test('files: a missing variable in a template stops planning and identifies the source', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/item': `\${missing}`,
      'layers/base/files.yaml': '"~/item": {template: true}',
    }),
    host,
  );
  await expect(plan(composed, new Map(), ['files'], nodeHome)).rejects.toThrow(
    /base.*item.*missing/,
  );
});
