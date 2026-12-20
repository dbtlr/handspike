import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A recipe's file, link and shared setting inside a checkout that a step of another recipe
// clones. One apply clones first, then writes, links and edits under the checkout, and verifies
// each. The Hub fixed every target and every wait before the run started.

const recipes = `recipes:
  git-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "\${path}", REMOTE: "\${remote}"}
        check: 'test -d "$DIR/.git"'
        apply: 'GIT_TERMINAL_PROMPT=0 git clone -q -- "$REMOTE" "$DIR"'
    expose:
      directory: {value: "~/\${path}", requires: [clone]}
  app-config:
    inputs: [directory]
    files:
      "\${directory}/app.toml": {content: "name = \\"managed\\"\\n"}
      "~/.config/app/current": {link: "\${directory}"}
      "\${directory}/old.conf": {state: absent}
    keys:
      editor:
        path: "\${directory}/.vscode/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: [example.lint]
`;

const uses = (remote: string) => `use:
  api:
    recipe: git-checkout
    with: {path: projects/api, remote: "${remote}"}
    compose:
      config: {recipe: app-config, with: {directory: {ref: directory}}}
`;

const git = (cwd: string, ...args: string[]) => {
  const ran = Bun.spawnSync(
    ['git', '-c', 'user.name=user', '-c', 'user.email=user@example.com', ...args],
    { cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' } },
  );
  if (ran.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')}: ${ran.stderr.toString()}`);
  }
};

/** A repository to clone, with these files committed. */
function upstream(scratch: string, files: Record<string, string>) {
  const repo = join(scratch, 'upstream');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  for (const [path, text] of Object.entries({ 'README.md': 'api\n', ...files })) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'start');
  return repo;
}

async function node(remote: (scratch: string) => string) {
  const scratch = makeScratchDirectory('agent-recipe-natives');
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': uses(remote(scratch)),
  });
  const trip = await startRoundTrip(scratch, { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  const cli = trip.hub.cli();
  const plan = async () => {
    const answer = await cli.plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const answer = await cli.apply((await plan()).digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => trip.hub.record(answer.run).endedAt !== undefined, 'the Hub records the run');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return Object.fromEntries(
      trip.hub
        .record(answer.run)
        .operations.map(({ id, status, detail }) => [id, { detail, status }]),
    );
  };
  const home = trip.agent.home;
  const backups = () =>
    readdirSync(scratch)
      .filter((name) => name.startsWith('backups-'))
      .map((name) => join(scratch, name));
  return { apply, backups, fleet, home, plan, scratch };
}

const clone = 'scripts.step:api.clone';
const file = 'files.file:~/projects/api/app.toml';
const removal = 'files.file:~/projects/api/old.conf';
const link = 'files.link:~/.config/app/current';
const key = 'settings.key:["~/projects/api/.vscode/settings.json",["extensions"]]';

test.each([
  ['supplies', { 'app.toml': 'name = "upstream"\n', 'old.conf': 'stale\n' }],
  ['omits', {}],
])(
  'one apply clones first, then writes the file the clone %s, links and edits beside another writer',
  async (supplies, files) => {
    const settings = { '.vscode/settings.json': '{"extensions": ["other.writer"]}\n' };
    const trip = await node((scratch) => upstream(scratch, { ...files, ...settings }));
    const first = await trip.plan();
    expect(first.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
      [file, [clone]],
      [removal, [clone]],
      [link, [clone]],
      [key, [clone]],
      [clone, []],
    ]);
    expect(describePlan(first.plan).join('\n')).toContain(
      '    waits for api.clone through recipes.git-checkout.expose.directory › use.api.compose.config.with.directory',
    );
    const ran = await trip.apply();
    expect(Object.keys(ran)).toEqual([file, removal, link, key, clone]);
    for (const each of Object.values(ran)) {
      expect(each.status).toBe('completed');
    }
    const checkout = join(trip.home, 'projects/api');
    expect(readFileSync(join(checkout, 'app.toml'), 'utf8')).toBe('name = "managed"\n');
    expect(readFileSync(join(checkout, 'README.md'), 'utf8')).toBe('api\n');
    // The removal the recipe declares takes the file the clone supplied, in this same apply.
    expect(() => lstatSync(join(checkout, 'old.conf'))).toThrow();
    expect(ran[removal]?.detail?.includes('backup in') ?? false).toBe(supplies === 'supplies');
    expect(readlinkSync(join(trip.home, '.config/app/current'))).toBe(checkout);
    expect(lstatSync(join(trip.home, '.config/app/current')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(checkout, '.vscode/settings.json'), 'utf8'))).toEqual({
      extensions: ['other.writer', 'example.lint'],
    });
    // The upstream file the write replaced is backed up. A file the clone omitted had nothing to keep.
    const saved = trip
      .backups()
      .map((folder) => join(folder, 'home/projects/api/app.toml'))
      .filter((path) => {
        try {
          return lstatSync(path).isFile();
        } catch {
          return false;
        }
      });
    if (supplies === 'supplies') {
      expect(ran[file]?.detail).toContain('backup in');
      expect(saved.map((path) => readFileSync(path, 'utf8'))).toEqual(['name = "upstream"\n']);
    } else {
      expect(ran[file]?.detail).not.toContain('backup in');
      expect(saved).toEqual([]);
    }
    // A settled Node plans nothing to change.
    const again = await trip.plan();
    expect(again.plan.run).toEqual([]);
    expect(again.plan.held).toEqual([]);
  },
  30000,
);

test('with the checkout settled, a changed file is written without running the clone again', async () => {
  const trip = await node((scratch) => upstream(scratch, {}));
  await trip.apply();
  await Bun.write(
    join(trip.fleet, 'layers/base/recipes.yaml'),
    recipes.replace(String.raw`name = \"managed\"`, String.raw`name = \"edited\"`),
  );
  const next = await trip.plan();
  expect(next.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [file, []],
  ]);
  expect(next.plan.run[0]?.trace?.requires.map(({ step }) => step)).toEqual(['api.clone']);
  expect(await trip.apply()).toEqual({ [file]: expect.objectContaining({ status: 'completed' }) });
  expect(readFileSync(join(trip.home, 'projects/api/app.toml'), 'utf8')).toBe('name = "edited"\n');
}, 30000);

test('a failed clone writes nothing under the checkout, and says why each was skipped', async () => {
  const trip = await node((scratch) => join(scratch, 'no-such-repository'));
  const ran = await trip.apply();
  expect(ran[clone]?.status).toBe('failed');
  for (const id of [file, removal, link, key]) {
    expect(ran[id]).toEqual({ detail: `requires ${clone}, which failed`, status: 'skipped' });
  }
  expect(() => lstatSync(join(trip.home, 'projects/api'))).toThrow();
  expect(() => lstatSync(join(trip.home, '.config/app/current'))).toThrow();
}, 30000);
