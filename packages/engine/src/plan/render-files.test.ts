import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { parse as parseToml } from 'smol-toml';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from '../layers/compose.js';
import { renderFiles } from './files.js';

function settings(format: string) {
  const repo = makeScratchDirectory('render-files');
  const node = hostSchema.parse({ name: 'node-a', os: 'debian' });
  const write = (scope: string, yaml: string) => {
    const dir = join(repo, 'layers', scope, 'files');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `settings.${format}.yaml`), yaml);
  };
  const read = async () => {
    const [file] = await renderFiles(await compose(repo, node));
    expect(file?.path).toBe(`~/settings.${format}`);
    const text = file?.content ?? '';
    return format === 'json' ? JSON.parse(text) : parseToml(text);
  };
  return { write, read };
}

test.each(['json', 'toml'])(
  'keeps literal exclusions through narrower scopes until explicitly removed in %s',
  async (format) => {
    const { write, read } = settings(format);
    write('base', 'includes: ["**", "!!**/dist", "!!!!x"]\nlabel: "!!x"');
    write('os-debian', 'includes: ["src", "!!**/dist"]');
    expect(await read()).toEqual({ includes: ['**', '!**/dist', '!!x', 'src'], label: '!!x' });
    write('host-node-a', 'includes: ["!!!**/dist", "!!!!!x", "!src"]');
    expect(await read()).toEqual({ includes: ['**'], label: '!!x' });
  },
);

test.each(['json', 'toml'])(
  'renders lists in both the first and newly added settings as %s',
  async (format) => {
    const { write, read } = settings(format);
    write(
      'base',
      `
editor:
  theme: light
  fonts: [mono, mono, serif, "!unused"]
  tools: [find, replace]
  profiles:
    - {name: main, color: blue}
    - {name: main, size: 12}
    - {name: old}
    - "!unused"
`,
    );
    write(
      'host-node-a',
      `
editor:
  theme: dark
  tools: ["!replace", find, format]
  profiles:
    - "!old"
    - {name: main, size: 14}
    - {name: work, tools: [find, find, "!unused"]}
  panel:
    tabs: [log, log, "!unused", output]
`,
    );

    expect(await read()).toEqual({
      editor: {
        theme: 'dark',
        fonts: ['mono', 'serif'],
        tools: ['find', 'format'],
        profiles: [
          { name: 'main', color: 'blue', size: 14 },
          { name: 'work', tools: ['find'] },
        ],
        panel: { tabs: ['log', 'output'] },
      },
    });
  },
);

test.each(['layers', 'layers/base/files', 'layers/base/files/source'])(
  'rechecks %s before reading a copy after composition',
  async (path) => {
    const repo = makeScratchDirectory('render-files');
    const node = hostSchema.parse({ name: 'node-a', os: 'debian' });
    mkdirSync(join(repo, 'layers/base/files'), { recursive: true });
    writeFileSync(join(repo, 'layers/base/files/source'), 'text');
    const composed = await compose(repo, node);
    const source = join(repo, path);
    renameSync(source, join(repo, 'moved'));
    symlinkSync(join(repo, 'moved'), source);
    await expect(renderFiles(composed)).rejects.toThrow(`${path} is invalid: symbolic link`);
  },
);

test('a parent redirected during the open cannot substitute different source bytes', async () => {
  const repo = makeScratchDirectory('render-files');
  const node = hostSchema.parse({ name: 'node-a', os: 'debian' });
  const dir = join(repo, 'layers/base/files');
  const other = join(repo, 'other');
  mkdirSync(dir, { recursive: true });
  mkdirSync(other);
  const source = join(dir, 'item');
  writeFileSync(source, 'planned');
  writeFileSync(join(other, 'item'), 'wrong');
  const composed = await compose(repo, node);
  const open = fs.open;
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
    if (path !== source) {
      return open(path, flags, mode);
    }
    renameSync(dir, join(repo, 'original'));
    symlinkSync(other, dir);
    const file = await open(path, flags, mode);
    renameSync(dir, join(repo, 'link'));
    renameSync(join(repo, 'original'), dir);
    return file;
  });
  onTestFinished(() => spy.mockRestore());
  await expect(renderFiles(composed)).rejects.toThrow('layers/base/files/item');
});

test.each(['json', 'toml'])(
  'substitutes composed values once in %s with typed whole references and literal names',
  async (format) => {
    const repo = makeScratchDirectory('render-values');
    const node = hostSchema.parse({ name: 'node-a', os: 'debian' });
    mkdirSync(join(repo, 'layers/base/files'), { recursive: true });
    mkdirSync(join(repo, 'layers/host-node-a/files'), { recursive: true });
    writeFileSync(
      join(repo, 'layers/base/variables.yaml'),
      `editor: {enabled: true, count: 5, data: "\${other}"}`,
    );
    writeFileSync(
      join(repo, 'layers/base/files', `tool.${format}.yaml`),
      [
        `enabled: "\${editor.enabled}"`,
        `count: "\${editor.count}"`,
        `label: "enabled=\${editor.enabled} count=\${editor.count} $ \${editor.data} $\${HOME}"`,
        `"\${key}": "\${missing}"`,
        `profiles: [{name: "\${literal}", value: "\${editor.count}"}]`,
      ].join('\n'),
    );
    writeFileSync(join(repo, 'layers/host-node-a/files', `tool.${format}.yaml`), `"\${key}": true`);
    const [file] = await renderFiles(await compose(repo, node));
    const content = file?.content ?? '';
    expect(format === 'json' ? JSON.parse(content) : parseToml(content)).toEqual({
      enabled: true,
      count: 5,
      label: `enabled=true count=5 $ \${other} \${HOME}`,
      [`\${key}`]: true,
      profiles: [{ name: `\${literal}`, value: 5 }],
    });
  },
);
