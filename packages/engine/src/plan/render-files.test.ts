import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { parse as parseToml } from 'smol-toml';
import { expect, test } from 'vite-plus/test';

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
