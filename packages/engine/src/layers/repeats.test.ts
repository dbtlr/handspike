import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { InvalidFleetFileError } from '../fleet/repo.js';
import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';

function checkout() {
  const repo = makeScratchDirectory('repeats');
  const host = hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev', 'editor'] });
  function write(scope: string, text: string, file = 'repeats.yaml') {
    const dir = join(repo, 'layers', scope);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return { write, read: () => compose(repo, host) };
}

const definition = `checkout:
  inputs: [dir, remote]
  steps:
    clone:
      inputs: {DIR: {entry: dir}, REMOTE: {entry: remote}, MODE: "\${clone.mode}"}
      outputs: [path]
      check: 'test -d "$DIR/.git"'
      apply: 'git clone "$REMOTE" "$DIR"'
    hooks:
      inputs: {DIR: {step: clone, output: path}}
      check: 'exit 1'
      apply: 'git -C "$DIR" config core.hooksPath .githooks'
`;

const entries = `checkout:
  entries:
    tool: {dir: "\${root}/tool", remote: "https://example.com/tool.git"}
    site: {dir: "\${root}/site", remote: "$\${HOME}/site.git"}
`;

test('each entry becomes its own steps, named by repeat, entry and step, in entry name order', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('tag-dev', entries);
  write('base', `root: "/srv/\${literal}"\nclone: {mode: fast}`, 'variables.yaml');
  const scripts = (await read()).scripts;
  expect([...scripts.keys()]).toEqual([
    'checkout.site.clone',
    'checkout.site.hooks',
    'checkout.tool.clone',
    'checkout.tool.hooks',
  ]);
  expect(scripts.get('checkout.tool.clone')).toEqual({
    name: 'checkout.tool.clone',
    state: 'present',
    // A variable's value and an entry's value are each inserted once, never expanded again.
    inputs: { DIR: `/srv/\${literal}/tool`, REMOTE: 'https://example.com/tool.git', MODE: 'fast' },
    outputs: ['path'],
    check: 'test -d "$DIR/.git"',
    apply: 'git clone "$REMOTE" "$DIR"',
    checkTimeoutSeconds: 30,
    changeTimeoutSeconds: 600,
  });
  expect(scripts.get('checkout.site.clone')?.inputs.REMOTE).toBe(`\${HOME}/site.git`);
  expect(scripts.get('checkout.site.hooks')?.inputs).toEqual({
    DIR: { step: 'checkout.site.clone', output: 'path' },
  });
});

test('a narrower scope replaces an entry as a unit, so its fields do not merge', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('tag-dev', entries);
  write('base', `root: /srv\nclone: {mode: fast}`, 'variables.yaml');
  write(
    'host-node-a',
    'checkout:\n  entries:\n    tool: {dir: /opt/tool, remote: "https://example.com/fork.git"}',
  );
  const result = await read();
  expect(result.scripts.get('checkout.tool.clone')?.inputs).toMatchObject({
    DIR: '/opt/tool',
    REMOTE: 'https://example.com/fork.git',
  });
  expect(result.origins).toContainEqual({
    path: ['repeats', 'checkout', 'entries', 'tool'],
    scopes: ['host-node-a'],
  });
  write('host-node-a', 'checkout:\n  entries:\n    tool: {dir: /opt/tool}');
  await expect(read()).rejects.toThrow(/checkout\.entries\.tool.*missing input remote/u);
});

test('null withdraws an entry, and only the Node settles tags that disagree about it', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('base', `root: /srv\nclone: {mode: fast}`, 'variables.yaml');
  write('tag-dev', entries);
  write('tag-editor', 'checkout:\n  entries:\n    site: null');
  await expect(read()).rejects.toThrow(/repeats\.checkout\.entries\.site.*tag-dev, tag-editor/u);
  write('host-node-a', 'checkout:\n  entries:\n    site: null');
  expect([...(await read()).scripts.keys()]).toEqual([
    'checkout.tool.clone',
    'checkout.tool.hooks',
  ]);
});

test('a narrower scope replaces the inputs and steps together, and tags that disagree need the Node', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('tag-dev', `${definition}  entries:\n    tool: {dir: /srv/tool}`);
  write(
    'tag-editor',
    'checkout:\n  inputs: [dir]\n  steps:\n    mark: {check: "exit 1", apply: "exit 0", inputs: {DIR: {entry: dir}}}',
  );
  await expect(read()).rejects.toThrow(
    /repeats\.checkout is invalid: conflicting declarations in tag-dev, tag-editor/u,
  );
  write(
    'host-node-a',
    'checkout:\n  inputs: [dir]\n  steps:\n    mark: {check: "exit 1", apply: "exit 0", inputs: {DIR: {entry: dir}}}',
  );
  expect([...(await read()).scripts.keys()]).toEqual(['checkout.tool.mark']);
});

test('a scripts.yaml step can take an output from a repeated step by its full name', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('base', `root: /srv\nclone: {mode: fast}`, 'variables.yaml');
  write('tag-dev', entries);
  write(
    'base',
    'report: {check: "exit 1", apply: "exit 0", inputs: {DIR: {step: checkout.tool.clone, output: path}}}',
    'scripts.yaml',
  );
  const names = [...(await read()).scripts.keys()];
  expect(names.indexOf('report')).toBeGreaterThan(names.indexOf('checkout.tool.clone'));
});

test('a repeat with no entries places nothing', async () => {
  const { read, write } = checkout();
  write('base', definition);
  expect((await read()).scripts.size).toBe(0);
});

test.each([
  [
    'checkout:\n  entries:\n    tool: {dir: /a, remote: /b, extra: /c}',
    /checkout\.entries\.tool.*unknown input extra/u,
  ],
  ['checkout:\n  entries:\n    tool: {dir: /a}', /checkout\.entries\.tool.*missing input remote/u],
  [
    'checkout:\n  entries:\n    tool: {dir: /a, remote: /b, state: gone}',
    /checkout\.entries\.tool.*state.*present or absent/u,
  ],
  [
    'checkout:\n  entries:\n    tool: {dir: /a, state: absent}',
    /checkout\.entries\.tool.*missing input remote/u,
  ],
  [
    'checkout:\n  entries:\n    tool: {dir: /a, remote: /b, extra: /c, state: absent}',
    /checkout\.entries\.tool.*unknown input extra/u,
  ],
  ['other:\n  entries:\n    tool: {dir: /a}', /repeats\.yaml: other.*no scope declares its steps/u],
  ['checkout:\n  entries:\n    tool: {dir: /a, remote: 3}', /checkout\.entries\.tool/u],
  ['checkout:\n  entries:\n    tool: [dir]', /checkout\.entries\.tool/u],
  ['checkout:\n  entries:\n    a.b: {dir: /a, remote: /b}', /a\.b.*letters, digits, - and _/u],
  ['check out:\n  entries: {}', /check out.*letters, digits, - and _/u],
  ['checkout:\n  inputs: [dir]', /checkout.*steps/u],
  [
    'checkout:\n  inputs: [dir]\n  steps:\n    a/b: {check: "exit 1", apply: "exit 0"}',
    /a\/b.*letters, digits, - and _/u,
  ],
  [
    'checkout:\n  inputs: [di.r]\n  steps:\n    a: {check: "exit 1", apply: "exit 0"}',
    /di\.r.*letters, digits, - and _/u,
  ],
  [
    'checkout:\n  inputs: [state]\n  steps:\n    a: {check: "exit 1", apply: "exit 0"}',
    /checkout.*state/u,
  ],
  [
    'checkout:\n  inputs: [dir, dir]\n  steps:\n    a: {check: "exit 1", apply: "exit 0"}',
    /checkout.*duplicate input dir/u,
  ],
  ['checkout:\n  inputs: [dir]\n  steps:\n    a: {check: "exit 1"}', /checkout\.steps\.a.*apply/u],
  [
    'checkout:\n  inputs: [dir]\n  steps:\n    a: {check: "exit 1", apply: "exit 0", inputs: {D: {entry: nope}}}',
    /checkout\.steps\.a.*undeclared input nope/u,
  ],
  [
    'checkout:\n  inputs: [dir]\n  steps:\n    a: {check: "exit 1", apply: "exit 0", inputs: {D: {step: elsewhere, output: x}}}',
    /checkout\.steps\.a.*elsewhere is not a step of repeat checkout/u,
  ],
  ['checkout:\n  extra: 1', /checkout/u],
  ['[checkout]', /expected a map/u],
])('planning refuses %s', async (text, message) => {
  const { read, write } = checkout();
  write('base', definition);
  write('tag-dev', text);
  await expect(read()).rejects.toThrow(message);
});

test('a repeated step cannot take the full name of a scripts.yaml step', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('tag-dev', 'checkout:\n  entries:\n    tool: {dir: /a, remote: /b}');
  write('base', 'clone: {mode: fast}', 'variables.yaml');
  write('base', 'checkout.tool.hooks: {check: "exit 1", apply: "exit 0"}', 'scripts.yaml');
  await expect(read()).rejects.toThrow(/checkout\.tool\.hooks.*also a step in scripts\.yaml/u);
});

test('a withdrawal under a repeat no scope declares fails, so a misspelled name cannot keep an entry placed', async () => {
  const { read, write } = checkout();
  write('base', `${definition}  entries:\n    tool: {dir: /a, remote: /b}`);
  write('base', 'clone: {mode: fast}', 'variables.yaml');
  write('host-node-a', 'chekout:\n  entries:\n    tool: null');
  await expect(read()).rejects.toThrow(/repeats\.yaml: chekout.*no scope declares its steps/u);
});

const removable = `checkout:
  inputs: [dir, remote]
  steps:
    clone:
      inputs: {DIR: {entry: dir}, REMOTE: {entry: remote}}
      outputs: [path]
      check: 'test -d "$DIR/.git"'
      apply: 'git clone "$REMOTE" "$DIR"'
      down: 'rm -r "$DIR"'
    hooks:
      inputs: {DIR: {step: clone, output: path}}
      check: 'exit 1'
      apply: 'git -C "$DIR" config core.hooksPath .githooks'
      down: 'git -C "$DIR" config --unset core.hooksPath'
`;

test('an absent entry places each of its steps as an absent step with the entry values', async () => {
  const { read, write } = checkout();
  write('base', removable);
  write(
    'tag-dev',
    'checkout:\n  entries:\n    tool: {dir: /srv/tool, remote: /r/tool, state: absent}\n    site: {dir: /srv/site, remote: /r/site, state: present}',
  );
  const scripts = (await read()).scripts;
  expect(scripts.get('checkout.tool.clone')).toMatchObject({
    state: 'absent',
    inputs: { DIR: '/srv/tool', REMOTE: '/r/tool' },
    down: 'rm -r "$DIR"',
  });
  expect(scripts.get('checkout.tool.hooks')).toMatchObject({
    state: 'absent',
    inputs: { DIR: { step: 'checkout.tool.clone', output: 'path' } },
  });
  expect(scripts.get('checkout.site.clone')?.state).toBe('present');
  expect(scripts.get('checkout.site.hooks')?.state).toBe('present');
});

test('an absent entry overrides the state its steps declare', async () => {
  const { read, write } = checkout();
  write(
    'base',
    `checkout:
  inputs: [dir]
  steps:
    mark: {state: present, check: "exit 1", apply: "exit 0", down: "exit 0", inputs: {DIR: {entry: dir}}}
`,
  );
  write('tag-dev', 'checkout:\n  entries:\n    tool: {dir: /a, state: absent}');
  expect((await read()).scripts.get('checkout.tool.mark')?.state).toBe('absent');
});

test('a narrower scope that restates an entry as absent removes it on that Node only', async () => {
  const { read, write } = checkout();
  write('base', removable);
  write('tag-dev', 'checkout:\n  entries:\n    tool: {dir: /srv/tool, remote: /r/tool}');
  expect((await read()).scripts.get('checkout.tool.clone')?.state).toBe('present');
  write(
    'host-node-a',
    'checkout:\n  entries:\n    tool: {dir: /srv/tool, remote: /r/tool, state: absent}',
  );
  const result = await read();
  expect(result.scripts.get('checkout.tool.clone')?.state).toBe('absent');
  expect(result.origins).toContainEqual({
    path: ['repeats', 'checkout', 'entries', 'tool'],
    scopes: ['host-node-a'],
  });
});

test('an absent entry with a step that has no down names the step and the way to keep its resources', async () => {
  const { read, write } = checkout();
  write('base', definition);
  write('base', 'clone: {mode: fast}', 'variables.yaml');
  write('tag-dev', 'checkout:\n  entries:\n    tool: {dir: /a, remote: /b, state: absent}');
  const error: unknown = await read().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(InvalidFleetFileError);
  const { message } = error as InvalidFleetFileError;
  expect(message).toMatch(
    /repeats\.yaml: checkout\.entries\.tool.*step clone has no down.*give the step a down.*null/iu,
  );
  expect(message).not.toMatch(/requires down/u);
});
