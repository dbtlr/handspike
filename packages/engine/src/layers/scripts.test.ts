import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';

function checkout() {
  const repo = makeScratchDirectory('scripts');
  const host = hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev', 'editor'] });
  function write(scope: string, text: string, file = 'scripts.yaml') {
    const dir = join(repo, 'layers', scope);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return { write, read: () => compose(repo, host) };
}

test('a narrower step replaces the whole declaration and expands only its environment once', async () => {
  const { read, write } = checkout();
  write(
    'base',
    'version: {check: "exit 1", apply: "exit 4", elevation: root, checkAs: user, outputs: [old]}',
  );
  write(
    'tag-dev',
    `version:
  check: 'test "\${HOME}" = "$PWD"'
  apply: 'echo "$VERSION"'
  inputs: {VERSION: "\${tool.version}", ESC: "$\${HOME}", DATA: "\${data}"}
`,
  );
  write('host-node-a', `tool: {version: 2}\ndata: "\${tool.version}"`, 'variables.yaml');
  const result = await read();
  expect(result.scripts.get('version')).toEqual({
    name: 'version',
    state: 'present',
    check: `test "\${HOME}" = "$PWD"`,
    apply: 'echo "$VERSION"',
    inputs: { VERSION: '2', ESC: `\${HOME}`, DATA: `\${tool.version}` },
    checkTimeoutSeconds: 30,
    changeTimeoutSeconds: 600,
    outputs: [],
  });
  expect(result.origins).toContainEqual({ path: ['scripts', 'version'], scopes: ['tag-dev'] });
});

test('conflicting tag steps must be resolved by a whole Node step', async () => {
  const { read, write } = checkout();
  write('tag-editor', 'tool: {check: "exit 1", apply: "exit 4"}');
  write('tag-dev', 'tool: {check: "exit 1", apply: "exit 5"}');
  await expect(read()).rejects.toThrow(/scripts.tool.*tag-dev.*tag-editor/u);
  write('host-node-a', 'tool: {state: absent, check: "exit 1", down: "exit 0"}');
  expect((await read()).scripts.get('tool')?.apply).toBeUndefined();
});

test.each([
  ['elevation: admin', /elevation/u],
  ['checkAs: user', /checkAs/u],
  ['elevation: sudo, checkAs: root', /checkAs/u],
  ['inputs: {SUDO_ASKPASS: nope}', /SUDO_ASKPASS/u],
  ['outputs: [../outside]', /outputs/u],
  ['outputs: [2wrong]', /outputs/u],
  ['outputs: [a, a]', /duplicate/u],
  ['inputs: {PATH: x}', /PATH/u],
  ['inputs: {IFS: ":"}', /IFS/u],
  ['inputs: {SHLVL: "42"}', /SHLVL/u],
  ['inputs: {BASH_VERSION: example}', /BASH_VERSION/u],
  ['down: "exit 0", outputs: [IFS]', /IFS/u],
  ['down: "exit 0", outputs: [RANDOM]', /RANDOM/u],
  ['inputs: {BASH_ENV: env}', /BASH_ENV/u],
  ['inputs: {__proto__: x}', /__proto__/u],
  ['inputs: {bad-name: x}', /inputs/u],
  [`inputs: {VALUE: "\${missing}"}`, /tool.inputs.VALUE.*missing/u],
  ['inputs: {a: x}, outputs: [a]', /collides/u],
  ['checkTimeoutSeconds: 0', /checkTimeoutSeconds/u],
  ['changeTimeoutSeconds: 1.5', /changeTimeoutSeconds/u],
  ['state: absent', /down/u],
  ['typo: x', /typo/u],
  ['inputs: {SOURCE: {step: missing, output: path}}', /unknown step.*missing/u],
  ['inputs: {SOURCE: {step: version, output: typo}}', /undeclared output.*typo/u],
  ['outputs: [path], inputs: {SOURCE: {step: tool, output: path}}', /cycle.*tool/u],
] as const)('refuses invalid scripts before apply (%s)', async (field, problem) => {
  const { read, write } = checkout();
  write(
    'base',
    `tool: {check: "exit 1", apply: "exit 4", ${field}}
version: {check: "exit 1", apply: "exit 4", outputs: [path]}`,
  );
  await expect(read()).rejects.toThrow(problem);
});

test('a dependency cycle across scopes names the steps', async () => {
  const { read, write } = checkout();
  const step = (name: string, after: string) => `${name}:
  check: "exit 0"
  apply: "exit 4"
  outputs: [path]
  inputs: {SOURCE: {step: ${after}, output: path}}`;
  write('base', step('first', 'second'));
  write('tag-dev', step('second', 'first'));
  await expect(read()).rejects.toThrow(/cycle.*first.*second/u);
});

test('removing the last step leaves an empty script document with no operation', async () => {
  const { read, write } = checkout();
  write('base', '# no steps left\n');
  expect((await read()).scripts.size).toBe(0);
});

test('a script names literal passwordless sudo calls without changing its account', async () => {
  const { read, write } = checkout();
  write(
    'base',
    `refresh:
  passwordlessSudo:
    - command: /usr/bin/example
      args: ["one word", "-v", "$HOME"]
  check: "exit 1"
  apply: "exit 0"`,
  );
  const step = (await read()).scripts.get('refresh');
  expect(step?.passwordlessSudo).toEqual([
    { command: '/usr/bin/example', args: ['one word', '-v', '$HOME'] },
  ]);
  expect(step?.elevation).toBeUndefined();
});

test.each([
  '[]',
  '[{command: example, args: []}]',
  '[{command: /usr/../example, args: []}]',
  '[{command: /usr/bin/example}]',
  '[{command: /usr/bin/example, args: "a b"}]',
  '[{command: /usr/bin/example, args: [false]}]',
  '[{command: /usr/bin/example, args: [], grant: true}]',
  String.raw`[{command: /usr/bin/example, args: ["a\nb"]}]`,
  '[{command: /usr/bin/example, args: [ghp_abcdefghijklmnopqrstuvwxyz]}]',
])('refuses malformed or sensitive permission checks (%s)', async (value) => {
  const { read, write } = checkout();
  write('base', `tool: {check: "exit 1", apply: "exit 4", passwordlessSudo: ${value}}`);
  await expect(read()).rejects.toThrow(/passwordlessSudo/u);
});
