import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import type { ProgramCall } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

const schema = JSON.stringify([
  {
    property_name: 'client-code',
    value_type: 'true_false',
    required: true,
    default_value: 'true',
    description: 'Client-owned code.',
  },
  {
    property_name: 'retired',
    value_type: 'true_false',
    required: true,
    default_value: 'false',
    description: 'Retired.',
  },
]);

function fixture(): { repo: string; home: string } {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-ws-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  const files: Record<string, string> = {
    'fleet/hosts/mac.yaml': 'name: mac\nos: darwin\nroles: [team]\n',
    'fleet/roles/team.yaml': 'name: team\n',
    'layers/base/workspaces.yaml':
      '# Mine.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n',
    'layers/base/repositories.yaml': 'default: user\nowners:\n  - { name: user }\n',
    'layers/role-team/repositories.yaml':
      'owners:\n  - { name: org-b, naming: "{user}-{name}", visibility: internal }\n',
    'layers/base/templates.yaml':
      'common: { source: templates/common }\ntemplates:\n  - { name: bun, source: templates/bun, description: Bun and TypeScript }\n',
    'templates/common/copier.yml': 'name: { type: str }\n',
    'templates/bun/copier.yml':
      'name: { type: str }\ncli: { type: bool, default: false, help: Add a bin entry }\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  mkdirSync(join(home, '.config', 'handspike'), { recursive: true });
  writeFileSync(join(home, '.config', 'handspike', 'host'), 'mac\n');
  return { repo, home };
}

/** gh and git as a fresh account sees them; records every call. */
function programs(calls: ProgramCall[]) {
  return {
    gh: (call: ProgramCall) => {
      calls.push(call);
      const a = call.args.join(' ');
      if (a === 'api user --jq .login') {
        return { stdout: 'user\n' };
      }
      if (a === 'config get git_protocol') {
        return { stdout: 'https\n' };
      }
      if (a.startsWith('api orgs/org-b/properties/schema')) {
        return { stdout: schema };
      }
      if (a.startsWith('api repos/')) {
        return { code: 1, stderr: 'Not Found' };
      }
      return { stdout: '{}' };
    },
    git: (call: ProgramCall) => {
      calls.push(call);
      return call.args.includes('rev-parse') || call.args.includes('remote.origin.url')
        ? { code: 1 }
        : {};
    },
    mise: (call: ProgramCall) => {
      calls.push(call);
      return {};
    },
  };
}

test('questions lists the owner, visibility, and property questions with their defaults, and changes nothing', async () => {
  const { repo, home } = fixture();
  const mock = mockProcess({
    argv: ['workspace', 'questions', '--owner', 'org-b'],
    cwd: repo,
    env: { HOME: home },
    programs: programs([]),
  });
  const code = await handspike.run({ process: mock });
  expect(mock.stderr.text).toBe('');
  expect(code).toBe(0);
  const out = JSON.parse(mock.stdout.text) as {
    repo: string;
    questions: { name: string; default?: string; choices?: string[] }[];
  };
  expect(out.repo).toBe('org-b/user-{name}');
  expect(out.questions.map((q) => [q.name, q.default ?? null])).toEqual([
    ['name', null],
    ['owner', 'user'],
    ['description', null],
    ['visibility', 'internal'],
    ['property.client-code', 'true'],
    ['property.retired', 'false'],
    ['template', null],
    ['tool', null],
  ]);
  expect(out.questions.find((q) => q.name === 'owner')?.choices).toEqual(['user', 'org-b', 'none']);
});

test('new creates the folder and git repo, declares it in base, then creates and pushes the GitHub repo', async () => {
  const { repo, home } = fixture();
  const calls: ProgramCall[] = [];
  const argv = [
    'workspace',
    'new',
    'api',
    '--owner',
    'org-b',
    '--description',
    'An API',
    '--property',
    'client-code=false',
    '--yes',
  ];
  const mock = mockProcess({ argv, cwd: repo, env: { HOME: home }, programs: programs(calls) });
  expect(await handspike.run({ process: mock })).toBe(0);

  const acting = calls.filter(
    (c) =>
      !c.args.includes('rev-parse') &&
      !c.args.includes('remote.origin.url') &&
      !(c.command === 'gh' && c.args[0] !== 'api'),
  );
  expect(
    acting
      .map((c) => `${c.command} ${c.args.join(' ')}`)
      .filter(
        (c) =>
          !c.startsWith('gh api user') &&
          !c.includes('properties/schema') &&
          !c.includes('repos/org-b'),
      ),
  ).toEqual([
    'git init',
    `mise exec -- copier copy --defaults --overwrite --trust --data name=api --data description=An API --data owner=org-b --data repo=org-b/user-api ${join(repo, 'templates/common')} ${join(home, 'workspaces/api')}`,
    'git add -A',
    'git commit --allow-empty -m Start api',
    'gh api -X POST orgs/org-b/repos --input -',
    'git remote add origin https://github.com/org-b/user-api.git',
    'git push -u origin HEAD',
  ]);
  const create = calls.find((c) => c.args.includes('POST'));
  expect(JSON.parse(create?.input ?? '{}')).toEqual({
    name: 'user-api',
    description: 'An API',
    visibility: 'internal',
    custom_properties: { 'client-code': 'false', retired: 'false' },
  });
  expect(existsSync(join(home, 'workspaces', 'api'))).toBe(true);
  expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).toBe(
    '# Mine.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n  - { name: api, remote: https://github.com/org-b/user-api.git }\n',
  );
});

test('owner none makes a local workspace with no GitHub calls, and adds it to T3 Code when t3 is installed', async () => {
  const { repo, home } = fixture();
  const calls: ProgramCall[] = [];
  const t3 = join(home, '.t3', 'bin', 't3');
  mkdirSync(dirname(t3), { recursive: true });
  writeFileSync(t3, '');
  const t3Program = (call: ProgramCall) => {
    calls.push(call);
    return call.args[0] === 'thread' ? { code: 1, stderr: 'No T3 Code project matches it.' } : {};
  };
  const mock = mockProcess({
    argv: ['workspace', 'new', 'scratch', '--owner', 'none', '--yes'],
    cwd: repo,
    env: { HOME: home },
    programs: { ...programs(calls), [t3]: t3Program },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(calls.filter((c) => c.command === 'gh')).toEqual([]);
  expect(calls.filter((c) => c.command === t3).map((c) => c.args.join(' '))).toEqual([
    `project add ${join(home, 'workspaces', 'scratch')} --title scratch`,
  ]);
  expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).toContain(
    '- { name: scratch, remote: null }',
  );
});

test('without --yes and no terminal to ask, nothing is created', async () => {
  const { repo, home } = fixture();
  const mock = mockProcess({
    argv: ['workspace', 'new', 'api', '--owner', 'none'],
    cwd: repo,
    env: { HOME: home },
    programs: programs([]),
  });
  await handspike.run({ process: mock });
  expect(existsSync(join(home, 'workspaces', 'api'))).toBe(false);
  expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).not.toContain(
    'api',
  );
});

test('a failed step stops the run and says how to continue', async () => {
  const { repo, home } = fixture();
  const calls: ProgramCall[] = [];
  const base = programs(calls);
  const failingPush = {
    ...base,
    git: (c: ProgramCall) =>
      c.args[0] === 'push' ? { code: 1, stderr: 'fatal: no access' } : base.git(c),
  };
  const mock = mockProcess({
    argv: ['workspace', 'new', 'api', '--owner', 'user', '--yes'],
    cwd: repo,
    env: { HOME: home },
    programs: failingPush,
  });
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('run the same command again');
  expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).toContain(
    '- { name: api, remote: null }',
  );
});

test('a stack template renders after common into the new git repo, with handspike values and answers as data, then tools are added, before the first commit', async () => {
  const { repo, home } = fixture();
  const calls: ProgramCall[] = [];
  const argv = [
    'workspace',
    'new',
    'api',
    '--owner',
    'none',
    '--description',
    'An API',
    '--template',
    'bun',
    '--answer',
    'cli=true',
    '--tool',
    'node@24',
    '--yes',
  ];
  const mock = mockProcess({ argv, cwd: repo, env: { HOME: home }, programs: programs(calls) });
  expect(await handspike.run({ process: mock })).toBe(0);
  const dir = join(home, 'workspaces', 'api');
  const data = [
    '--data',
    'cli=true',
    '--data',
    'name=api',
    '--data',
    'description=An API',
    '--data',
    'owner=none',
    '--data',
    'repo=',
  ];
  expect(
    calls.filter((c) => !c.args.includes('rev-parse')).map((c) => [c.command, ...c.args]),
  ).toEqual([
    ['git', 'init'],
    [
      'mise',
      'exec',
      '--',
      'copier',
      'copy',
      '--defaults',
      '--overwrite',
      '--trust',
      ...data,
      join(repo, 'templates/common'),
      dir,
    ],
    [
      'mise',
      'exec',
      '--',
      'copier',
      'copy',
      '--defaults',
      '--overwrite',
      '--trust',
      ...data,
      join(repo, 'templates/bun'),
      dir,
    ],
    ['mise', 'use', 'node@24'],
    ['git', 'add', '-A'],
    ['git', 'commit', '--allow-empty', '-m', 'Start api'],
  ]);
  expect(calls.find((c) => c.args.includes('copier'))?.env.MISE_TRUSTED_CONFIG_PATHS).toBe(dir);
});

test('a template rendered into a workspace that is already committed and declared leaves the files for review and nothing to commit in handspike', async () => {
  const { repo, home } = fixture();
  writeFileSync(
    join(repo, 'layers', 'base', 'workspaces.yaml'),
    'root: ~/workspaces\nrepos:\n  - { name: notes, remote: null }\n',
  );
  mkdirSync(join(home, 'workspaces', 'notes', '.git'), { recursive: true });
  const base = programs([]);
  const committed = {
    ...base,
    git: (c: ProgramCall) => (c.args.includes('HEAD') ? {} : base.git(c)),
  };
  const argv = ['workspace', 'new', 'notes', '--owner', 'none', '--template', 'bun', '--yes'];
  const mock = mockProcess({ argv, cwd: repo, env: { HOME: home }, programs: committed });
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(mock.stderr.text).toContain('left uncommitted');
  expect(mock.stderr.text).not.toContain('workspaces.yaml now declares');
});

test('handspike records the templates it rendered in .git, outside the workspace files, so a rerun does not render them again', async () => {
  const { repo, home } = fixture();
  writeFileSync(
    join(repo, 'layers', 'base', 'workspaces.yaml'),
    'root: ~/workspaces\nrepos:\n  - { name: notes, remote: null }\n',
  );
  const dir = join(home, 'workspaces', 'notes');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const calls: ProgramCall[] = [];
  const base = programs(calls);
  const committed = {
    ...base,
    git: (c: ProgramCall) => (c.args.includes('HEAD') ? {} : base.git(c)),
  };
  const argv = ['workspace', 'new', 'notes', '--owner', 'none', '--template', 'bun', '--yes'];
  expect(
    await handspike.run({
      process: mockProcess({ argv, cwd: repo, env: { HOME: home }, programs: committed }),
    }),
  ).toBe(0);
  expect(readFileSync(join(dir, '.git', 'handspike-templates'), 'utf8')).toBe('common\nbun\n');

  calls.length = 0;
  const rerun = mockProcess({ argv, cwd: repo, env: { HOME: home }, programs: committed });
  expect(await handspike.run({ process: rerun })).toBe(0);
  expect(rerun.stderr.text).toContain('already created');
  expect(calls.filter((c) => c.args.includes('copier'))).toEqual([]);
});

test('questions for a template include its copier.yml questions, and an unknown answer is refused', async () => {
  const { repo, home } = fixture();
  const ask = mockProcess({
    argv: ['workspace', 'questions', '--owner', 'none', '--template', 'bun'],
    cwd: repo,
    env: { HOME: home },
    programs: programs([]),
  });
  expect(await handspike.run({ process: ask })).toBe(0);
  const out = JSON.parse(ask.stdout.text) as {
    questions: { name: string; flag: string; template?: string }[];
  };
  expect(out.questions.map((q) => q.name)).toEqual([
    'name',
    'owner',
    'description',
    'template',
    'answer.cli',
    'tool',
  ]);
  expect(out.questions.find((q) => q.name === 'answer.cli')).toMatchObject({
    flag: '--answer cli=<value>',
    template: 'bun',
  });

  const wrong = mockProcess({
    argv: [
      'workspace',
      'new',
      'api',
      '--owner',
      'none',
      '--template',
      'bun',
      '--answer',
      'port=3',
      '--yes',
    ],
    cwd: repo,
    env: { HOME: home },
    programs: programs([]),
  });
  expect(await handspike.run({ process: wrong })).toBe(1);
  expect(wrong.stderr.text).toContain('common and bun ask: cli');
});

/**
 * programs(), where gh can read every repo, and each folder's origin is the one given. A clone
 * makes its folder, a work tree whose origin is what was cloned, as the workspace.clone formula
 * checks it after it clones.
 */
function cloning(calls: ProgramCall[], origins: Record<string, string> = {}) {
  const base = programs(calls);
  return {
    ...base,
    gh: (c: ProgramCall) =>
      c.args[0] === 'api' && c.args[1]?.startsWith('repos/') ? (calls.push(c), {}) : base.gh(c),
    git: (c: ProgramCall) => {
      if (c.args[0] === 'clone') {
        const [remote, dir] = c.args.slice(-2) as [string, string];
        mkdirSync(dir, { recursive: true });
        origins[dir] = remote;
        return base.git(c);
      }
      if (c.args.includes('rev-parse')) {
        return { stdout: 'true\n\n' };
      }
      const origin = c.args.includes('remote.origin.url') ? origins[c.args[1] ?? ''] : undefined;
      if (origin !== undefined) {
        return (calls.push(c), { stdout: `${origin}\n` });
      }
      return base.git(c);
    },
  };
}

function withT3(
  home: string,
  calls: ProgramCall[],
): Record<string, (c: ProgramCall) => { code?: number; stderr?: string }> {
  const t3 = join(home, '.t3', 'bin', 't3');
  mkdirSync(dirname(t3), { recursive: true });
  writeFileSync(t3, '');
  const projects = new Set<string>();
  return {
    // t3 has no project list: `thread list --project <dir>` fails for a folder that is not one.
    [t3]: (c) => {
      calls.push(c);
      if (c.args[0] === 'project') {
        projects.add(c.args[2] ?? '');
        return {};
      }
      return projects.has(c.args[c.args.indexOf('--project') + 1] ?? '')
        ? {}
        : { code: 1, stderr: 'No T3 Code project matches it.' };
    },
  };
}

test('add declares a repo from a declared owner in base, named by undoing its naming rule, then clones it and adds it to T3 Code', async () => {
  const { repo, home } = fixture();
  const calls: ProgramCall[] = [];
  const argv = ['workspace', 'add', 'https://github.com/org-b/user-tool', '--yes'];
  const mock = mockProcess({
    argv,
    cwd: repo,
    env: { HOME: home },
    programs: { ...cloning(calls), ...withT3(home, calls) },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  const dir = join(home, 'workspaces', 'tool');
  expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).toBe(
    '# Mine.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n  - { name: tool, remote: https://github.com/org-b/user-tool.git }\n',
  );
  const acting = calls
    .filter((c) => c.args[0] === 'clone' || c.args[0] === 'project')
    .map((c) => c.args.join(' '));
  expect(acting).toEqual([
    `clone --origin origin -- https://github.com/org-b/user-tool.git ${dir}`,
    `project add ${dir} --title tool`,
  ]);
  expect(mock.stderr.text).toContain('commit that change in the handspike repo');
});

test('a repo from an owner repositories.yaml does not declare is declared untrusted, unless --trust is given', async () => {
  const cases: [string[], string][] = [
    [[], '  - { name: thing, remote: https://github.com/someone/thing.git, trust: false }\n'],
    [['--trust'], '  - { name: thing, remote: https://github.com/someone/thing.git }\n'],
  ];
  for (const [flags, entry] of cases) {
    const { repo, home } = fixture();
    const mock = mockProcess({
      argv: ['workspace', 'add', 'git@github.com:someone/thing.git', ...flags, '--yes'],
      cwd: repo,
      env: { HOME: home },
      programs: cloning([]),
    });
    expect(await handspike.run({ process: mock })).toBe(0);
    const workspaces = readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8');
    expect(workspaces.slice(-entry.length)).toBe(entry);
  }
});

test('add adopts a folder already cloned from the repo: it declares the folder origin as it is and clones nothing', async () => {
  const { repo, home } = fixture();
  const dir = join(home, 'workspaces', 'fleet');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const calls: ProgramCall[] = [];
  const mock = mockProcess({
    argv: ['workspace', 'add', 'user/fleet', '--yes'],
    cwd: repo,
    env: { HOME: home },
    programs: cloning(calls, { [dir]: 'git@github.com:user/fleet.git' }),
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  const entry = '  - { name: fleet, remote: git@github.com:user/fleet.git }\n';
  const workspaces = readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8');
  expect(workspaces.slice(-entry.length)).toBe(entry);
  expect(calls.filter((c) => c.args[0] === 'clone')).toEqual([]);
});

test('add refuses a URL that is not GitHub, a repo gh cannot read, a name declared with another remote, and a folder with another origin', async () => {
  const cases: [string, (home: string) => Record<string, string>, boolean, RegExp][] = [
    ['https://gitlab.com/o/r', () => ({}), true, /not a GitHub repo/],
    ['user/missing', () => ({}), false, /cannot read user\/missing/],
    ['user/ccm', () => ({}), true, /already declared .* https:\/\/x\/ccm.git/],
    [
      'user/api',
      (home) => (
        mkdirSync(join(home, 'workspaces', 'api', '.git'), { recursive: true }),
        { [join(home, 'workspaces', 'api')]: 'git@github.com:else/api.git' }
      ),
      true,
      /has origin git@github.com:else\/api.git/,
    ],
  ];
  for (const [url, setup, readable, error] of cases) {
    const { repo, home } = fixture();
    const origins = setup(home);
    const programsFor = readable ? cloning([], origins) : programs([]);
    const mock = mockProcess({
      argv: ['workspace', 'add', url, '--yes'],
      cwd: repo,
      env: { HOME: home },
      programs: programsFor,
    });
    expect(await handspike.run({ process: mock })).toBe(1);
    expect(mock.stderr.text).toMatch(error);
    expect(readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8')).toBe(
      '# Mine.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n',
    );
  }
});
