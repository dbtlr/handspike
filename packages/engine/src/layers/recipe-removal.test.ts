import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';

// Removal follows ownership: only the declaration that manages a target removes it, and only while
// nothing present still waits for it. A reference passes a value and a prerequisite, never
// ownership.

function checkout() {
  const repo = makeScratchDirectory('recipe-removal');
  const host = hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] });
  function write(scope: string, text: string, file = 'recipes.yaml') {
    const dir = join(repo, 'layers', scope);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return { write, read: () => compose(repo, host) };
}

// The fleet's own recipes, each step with a down. Handspike knows none of these names.
const library = `recipes:
  checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "\${path}", REMOTE: "\${remote}"}
        check: 'test -d "$DIR/.git"'
        apply: 'git clone -- "$REMOTE" "$DIR"'
        down: 'rm -r -- "$DIR"'
    expose:
      directory: {value: "\${path}", requires: [clone]}
  project:
    inputs: [path, remote]
    use:
      source: {recipe: checkout, with: {path: "\${path}", remote: "\${remote}"}}
    expose:
      source: source.directory
  environment:
    inputs: [directory]
    steps:
      sync:
        inputs: {DIR: "\${directory}"}
        check: 'test -d "$DIR/.venv"'
        apply: 'uv sync --directory "$DIR"'
        down: 'rm -r -- "$DIR/.venv"'
  editor:
    inputs: [directory]
    steps:
      register:
        inputs: {DIR: "\${directory}"}
        check: 'grep -Fxq -- "$DIR" "$HOME/.projects"'
        apply: 'printf "%s\\n" "$DIR" >> "$HOME/.projects"'
        down: 'grep -Fxv -- "$DIR" "$HOME/.projects" > "$HOME/.projects.new"; mv "$HOME/.projects.new" "$HOME/.projects"'
  settings:
    inputs: [directory]
    files:
      "~/.config/app/current": {link: "\${directory}"}
`;

const api = (extra = '', editor = '{recipe: editor, with: {directory: {ref: source}}}') => `
  api:
    recipe: project
    with: {path: /srv/api, remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: environment, with: {directory: {ref: source}}}
      editor: ${editor}${extra}`;

const states = (scripts: ReadonlyMap<string, { state: string }>) =>
  Object.fromEntries([...scripts].map(([name, step]) => [name, step.state]));

test('an absent addition removes only its own steps and leaves the checkout and environment', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('tag-dev', `use:${api()}\n`);
  write(
    'host-node-a',
    `use:${api('', '{recipe: editor, with: {directory: {ref: source}}, state: absent}')}\n`,
  );
  const { scripts } = await read();
  expect(states(scripts)).toEqual({
    'api.source.clone': 'present',
    'api.env.sync': 'present',
    'api.editor.register': 'absent',
  });
});

test('an absent use removes every step it places, its additions included', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('tag-dev', `use:${api('\n    state: absent')}\n`);
  const { scripts } = await read();
  expect(states(scripts)).toEqual({
    'api.source.clone': 'absent',
    'api.env.sync': 'absent',
    'api.editor.register': 'absent',
  });
  // Both consumers wait for the checkout, so the plan removes them first.
  expect(scripts.get('api.env.sync')?.prerequisites).toEqual(['api.source.clone']);
});

test.each([
  [
    'a step with no down',
    'recipes:\n  bare:\n    steps:\n      s: {check: "exit 0", apply: "exit 0"}\nuse:\n  b: {recipe: bare, state: absent}\n',
    'recipes.yaml: use.b is invalid: the use is absent, and step s of recipe bare has no down. Give the step a down, or withdraw the use with null to leave its resources in place',
  ],
  [
    'a native declaration',
    'use:\n  s: {recipe: settings, with: {directory: /srv/api}, state: absent}\n',
    'recipes.yaml: use.s is invalid: the use is absent, and recipe settings declares file ~/.config/app/current, which an absent use cannot remove',
  ],
  [
    // A job has no absence to declare: withdrawing its use is what removes it.
    'a job, saying what withdrawal removes and what it leaves',
    'recipes:\n  nightly:\n    jobs:\n      report: {command: /usr/bin/true, schedule: {at: ["02:00"]}, log: ~/report.log}\nuse:\n  n: {recipe: nightly, state: absent}\n',
    'recipe nightly declares job report, which an absent use cannot remove. An absent use removes only script steps. Instead, withdraw the use with null. That removes its jobs on the next operator apply, and each setting value the Agent added and can still verify. Its files, links, packages and what its steps made stay in place. To remove a file, link or package too, declare it with state: absent in files.yaml or packages.yaml',
  ],
  [
    // An addition takes no null, so its withdrawal is its deletion from compose.
    'an addition whose step has no down, saying how to withdraw an addition',
    'recipes:\n  bare:\n    steps:\n      s: {check: "exit 0", apply: "exit 0"}\nuse:\n  b: {recipe: settings, with: {directory: /srv/api}, compose: {extra: {recipe: bare, state: absent}}}\n',
    'recipes.yaml: use.b.compose.extra is invalid: the use is absent, and step s of recipe bare has no down. Give the step a down, or delete the addition from compose to leave its resources in place',
  ],
  [
    'an addition that places a file, saying how to withdraw an addition',
    `use:${api('', '{recipe: settings, with: {directory: {ref: source}}, state: absent}')}\n`,
    'which an absent use cannot remove. An absent use removes only script steps. Instead, delete the addition from compose. That removes its jobs on the next operator apply',
  ],
  [
    'an addition that declares itself present',
    `use:${api('', '{recipe: editor, with: {directory: {ref: source}}, state: present}')}\n    state: absent\n`,
    'recipes.yaml: use.api.compose.editor.state is invalid: use.api is absent, so everything it places is removed, consumers first',
  ],
])('an absent use refuses %s', async (_, uses, error) => {
  const { read, write } = checkout();
  write('base', library);
  write('tag-dev', uses);
  await expect(read()).rejects.toThrow(error);
});

test('removing a checkout that a present step and a present link still wait for is refused, naming both and their scopes', async () => {
  const { read, write } = checkout();
  write('base', library);
  write(
    'tag-dev',
    `use:
  src: {recipe: checkout, with: {path: /srv/api, remote: "https://example.com/org/api.git"}}
  env: {recipe: environment, with: {directory: {ref: src.directory}}}
  link: {recipe: settings, with: {directory: {ref: src.directory}}}
`,
  );
  await expect(read()).resolves.toBeDefined();
  write(
    'host-node-a',
    'use:\n  src: {recipe: checkout, with: {path: /srv/api, remote: "https://example.com/org/api.git"}, state: absent}\n',
  );
  const refusal = read();
  await expect(refusal).rejects.toThrow(
    'step env.sync, placed by use.env in tag-dev at recipes.environment.steps.sync, waits for step src.clone, placed by use.src in host-node-a at recipes.checkout.steps.clone, which is absent. A target is removed only when nothing present still requires it: declare env.sync absent too, so it is removed first, or keep src.clone present',
  );
  await expect(refusal).rejects.toThrow(
    'link ~/.config/app/current, placed by use.link in tag-dev at recipes.settings.files.~/.config/app/current, waits for step src.clone, placed by use.src in host-node-a at recipes.checkout.steps.clone, which is absent. A target is removed only when nothing present still requires it: withdraw the use that places it, or keep src.clone present',
  );
  // Declaring the step consumer absent and withdrawing the link's use leaves a removal to plan.
  write(
    'host-node-a',
    `use:
  src: {recipe: checkout, with: {path: /srv/api, remote: "https://example.com/org/api.git"}, state: absent}
  env: {recipe: environment, with: {directory: {ref: src.directory}}, state: absent}
  link: null
`,
  );
  expect(states((await read()).scripts)).toEqual({ 'env.sync': 'absent', 'src.clone': 'absent' });
});

test('two uses that declare one checkout, one present and one absent, are refused with both sources', async () => {
  const { read, write } = checkout();
  write('base', library);
  write(
    'tag-dev',
    `use:
  keep: {recipe: checkout, with: {path: /srv/site, remote: "https://example.com/org/site.git"}}
  retire: {recipe: checkout, with: {path: /srv/site, remote: "https://example.com/org/site.git"}, state: absent}
`,
  );
  await expect(read()).rejects.toThrow(
    'the Fleet configuration is invalid: step retire.clone, from recipes.yaml use.retire in tag-dev at recipes.checkout.steps.clone, is absent, and step keep.clone, from recipes.yaml use.keep in tag-dev at recipes.checkout.steps.clone, is present with the same check, account and inputs. Both manage one target, so the down of retire.clone would remove what keep.clone declares. Declare the target once: withdraw one of them, or declare both absent',
  );
});

test('two declarations of one target agree while both are present or both absent', async () => {
  const { read, write } = checkout();
  write('base', library);
  const both = (state: string) => `use:
  one: {recipe: checkout, with: {path: /srv/site, remote: "https://example.com/org/site.git"}${state}}
  two: {recipe: checkout, with: {path: /srv/site, remote: "https://example.com/org/site.git"}${state}}
`;
  write('tag-dev', both(''));
  expect(states((await read()).scripts)).toEqual({
    'one.clone': 'present',
    'two.clone': 'present',
  });
  write('tag-dev', both(', state: absent'));
  expect(states((await read()).scripts)).toEqual({ 'one.clone': 'absent', 'two.clone': 'absent' });
});

test('a standalone step and a repeat entry that manage one target are refused with both scopes', async () => {
  const { read, write } = checkout();
  write(
    'base',
    'stamp: {inputs: {FILE: .stamp}, check: test -f "$FILE", apply: touch "$FILE"}\n',
    'scripts.yaml',
  );
  write(
    'tag-dev',
    `stamps:
  inputs: [file]
  steps:
    stamp:
      inputs: {FILE: {entry: file}}
      check: test -f "$FILE"
      apply: touch "$FILE"
      down: rm "$FILE"
  entries:
    old: {file: .stamp, state: absent}
`,
    'repeats.yaml',
  );
  await expect(read()).rejects.toThrow(
    'step stamps.old.stamp, from repeats.yaml stamps.entries.old in tag-dev, is absent, and step stamp, from scripts.yaml in base, is present',
  );
});

test('a refusal for a step a nested use places names the Fleet use that declared it, then the nested use', async () => {
  const { read, write } = checkout();
  write('base', library);
  write(
    'tag-dev',
    `use:
  api: {recipe: project, with: {path: /srv/api, remote: "https://example.com/org/api.git"}}
  env: {recipe: environment, with: {directory: {ref: api.source}}}
`,
  );
  write(
    'host-node-a',
    'use:\n  api: {recipe: project, with: {path: /srv/api, remote: "https://example.com/org/api.git"}, state: absent}\n',
  );
  await expect(read()).rejects.toThrow(
    'waits for step api.source.clone, placed by use.api in host-node-a, through recipes.project.use.source in base at recipes.checkout.steps.clone, which is absent',
  );
  write(
    'tag-dev',
    'use:\n  keep: {recipe: project, with: {path: /srv/api, remote: "https://example.com/org/api.git"}}\n',
  );
  write(
    'host-node-a',
    'use:\n  retire: {recipe: project, with: {path: /srv/api, remote: "https://example.com/org/api.git"}, state: absent}\n',
  );
  await expect(read()).rejects.toThrow(
    'step retire.source.clone, from recipes.yaml use.retire in host-node-a, through recipes.project.use.source in base at recipes.checkout.steps.clone, is absent, and step keep.source.clone, from recipes.yaml use.keep in tag-dev, through recipes.project.use.source in base at recipes.checkout.steps.clone, is present',
  );
});

test('a use inside a recipe definition takes no state: callers of the recipe decide its absence', async () => {
  const { read, write } = checkout();
  write(
    'base',
    `${library}  retired-project:
    inputs: [path, remote]
    use:
      source: {recipe: checkout, with: {path: "\${path}", remote: "\${remote}"}, state: absent}
`,
  );
  await expect(read()).rejects.toThrow(
    'recipes.retired-project.use.source: unknown field state. A use holds recipe, with, compose',
  );
});
