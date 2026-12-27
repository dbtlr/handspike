import { expect, test } from 'vite-plus/test';

import { brewChanges } from '../../../examples/inventory/recipes/manage.js';

function fixture() {
  const formulae = new Map([
    ['tool', '1.0'],
    ['local', '2.0'],
  ]);
  const writes: string[] = [];
  const checks: string[] = [];
  let dry: string | undefined = '==> Would install 1 formula:\napp';
  let deps: string | undefined;
  let refuse = false;
  let incomplete = false;
  const run = brewChanges(() => ({
    async read(args) {
      const [cmd, kind, mode] = args;
      if (cmd === 'deps') {
        return deps;
      }
      if (cmd === 'tap') {
        return '';
      }
      if (cmd === 'list') {
        if (incomplete) {
          return undefined;
        }
        if (kind === '--cask') {
          return '';
        }
        return [...formulae]
          .map(([name, version]) =>
            mode === '--full-name' ? name : `${name.split('/').at(-1)} ${version}`,
          )
          .join('\n');
      }
      if (args.includes('--dry-run')) {
        checks.push(args.join(' '));
        return dry;
      }
      writes.push(args.join(' '));
      if (refuse) {
        return undefined;
      }
      if (cmd === 'install') {
        if (mode === 'app') {
          formulae.set('lib', '1.0');
        }
        const name = mode === 'alias' || mode === 'homebrew/core/real' ? 'real' : mode!;
        formulae.set(name, '1.0');
      }
      if (cmd === 'uninstall') {
        formulae.delete(mode!);
      }
      return '';
    },
  }));
  return {
    breakRead: () => {
      incomplete = true;
    },
    checks,
    dependencies: (value: string) => {
      deps = value;
    },
    dryRun: (value: string | undefined) => {
      dry = value;
    },
    fail: () => {
      refuse = true;
    },
    formulae,
    run,
    writes,
  };
}
const owned = { adopted: true, sources: ['common', 'dev'], versions: ['1.0'] };
const request = { handBack: false, managed: { 'formula:tool': owned } };

test('selection explains adoption and keeps a shared tool while exposing drift', async () => {
  const { run, writes, formulae } = fixture();
  const groups = { common: { formulae: ['tool'] }, dev: { formulae: ['tool'] } };
  const preview = await run(groups, { handBack: false, managed: {} });
  expect(preview).toMatchObject({
    kind: 'planned',
    steps: [{ action: 'adopt', key: 'formula:tool', reason: expect.stringMatching(/common.*dev/) }],
  });
  if (preview.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  expect(
    await run(groups, { handBack: false, managed: {}, reviewed: preview.steps }),
  ).toMatchObject({ results: [{ outcome: 'verified', state: owned }] });
  formulae.set('tool', '3.0');
  expect(await run({ common: groups.common }, request)).toMatchObject({
    steps: [{ action: null, reason: expect.stringMatching(/common.*drift/i) }],
  });
  expect(writes).toEqual([]);
});

test('a handback only releases former selections and makes no native changes', async () => {
  const { run, writes, formulae } = fixture();
  const groups = { extra: { formulae: ['missing', 'local'] } };
  const back = { ...request, handBack: true };
  const plan = await run(groups, back);
  if (plan.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  expect(plan.steps.filter((s) => s.action)).toMatchObject([
    { action: 'hand-back', key: 'formula:tool' },
  ]);
  expect(await run(groups, { ...back, reviewed: plan.steps })).toMatchObject({
    results: [{ outcome: 'verified', state: null }],
  });
  expect(writes).toEqual([]);
  expect(formulae.get('tool')).toBe('1.0');
});

test('the last selector proposes a verified uninstall, never a removal of local packages', async () => {
  const { run, writes, formulae } = fixture();
  const plan = await run({}, request);
  if (plan.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  expect(plan.steps).toMatchObject([
    { action: 'uninstall', key: 'formula:tool', reason: expect.stringContaining('adopted') },
  ]);
  expect(await run({}, { ...request, reviewed: plan.steps })).toMatchObject({
    results: [{ after: { installed: false }, outcome: 'verified', state: null }],
  });
  expect(writes).toEqual(['uninstall --formula tool']);
  expect([...formulae.keys()]).toEqual(['local']);
  expect(await run({}, request)).toMatchObject({ steps: [{ action: 'release' }] });
});

test('refusal remains owed, incomplete observations block, and invalid names never reach brew', async () => {
  const { run, writes, fail, breakRead } = fixture();
  const plan = await run({}, request);
  if (plan.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  fail();
  expect(await run({}, { ...request, reviewed: plan.steps })).toMatchObject({
    results: [{ outcome: 'failed' }],
  });
  expect(await run({}, request)).toEqual(plan);
  breakRead();
  expect(await run({}, { ...request, reviewed: plan.steps })).toMatchObject({ kind: 'blocked' });
  expect(await run({ bad: { formulae: ['--force'] } }, request)).toMatchObject({ kind: 'invalid' });
  expect(writes).toHaveLength(1);
});

test('install missing selections, then leave a quiet plan with local items untouched', async () => {
  const { run, writes, formulae } = fixture();
  const groups = { common: { formulae: ['example/local/new'] } };
  const empty = { handBack: false, managed: {} };
  const preview = await run(groups, empty);
  if (preview.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  expect(preview.steps).toMatchObject([{ action: 'install' }]);
  const result = await run(groups, { ...empty, reviewed: preview.steps });
  const added = result.kind === 'applied' ? result.results[0] : null;
  if (added?.outcome !== 'verified') {
    throw new Error('Expected installation');
  }
  expect(
    await run(groups, { handBack: false, managed: { [added.key]: added.state } }),
  ).toMatchObject({ steps: [{ action: null }] });
  expect(writes).toEqual(['install --formula example/local/new']);
  expect(formulae.get('local')).toBe('2.0');
});

test('long selection lists survive adoption, uninstall and handback', async () => {
  const { run } = fixture();
  const groups = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`engineering-profile-${i}`, { formulae: ['tool'] }]),
  );
  const empty = { handBack: false, managed: {} };
  const p = await run(groups, empty);
  if (p.kind !== 'planned') {
    throw new Error('Expected preview');
  }
  expect(p.steps[0]?.reason).toContain('engineering-profile-29');
  const result = await run(groups, { ...empty, reviewed: p.steps });
  const first = result.kind === 'applied' ? result.results[0] : null;
  if (first?.outcome !== 'verified') {
    throw new Error('Expected adoption');
  }
  const managed = { [first.key]: first.state };
  expect(await run({}, { handBack: false, managed })).toMatchObject({
    steps: [{ action: 'uninstall' }],
  });
  expect(await run({}, { handBack: true, managed })).toMatchObject({
    steps: [{ action: 'hand-back' }],
  });
});

test('another tap cannot block releasing a missing key or be overwritten by install', async () => {
  const { run, writes } = fixture();
  const managed = { 'formula:other/local/tool': owned };
  const gone = { handBack: false, managed };
  const plan = await run({}, gone);
  if (plan.kind !== 'planned') {
    throw new Error('Expected release');
  }
  expect(plan.steps[0]?.action).toBe('release');
  expect(await run({}, { ...gone, reviewed: plan.steps })).toMatchObject({
    results: [{ outcome: 'verified', state: null }],
  });
  expect(await run({}, { handBack: true, managed })).toMatchObject({
    steps: [{ action: 'hand-back' }],
  });
  expect(await run({ common: { formulae: ['other/local/tool'] } }, gone)).toMatchObject({
    kind: 'blocked',
  });
  expect(writes).toEqual([]);
});

test('an earlier install can satisfy a later dependency, never an unreviewed local change', async () => {
  const { run, formulae, writes } = fixture();
  const groups = { dev: { formulae: ['app', 'lib'] } };
  const empty = { handBack: false, managed: {} };
  const plan = await run(groups, empty);
  if (plan.kind !== 'planned') {
    throw new Error('Expected two installs');
  }
  formulae.set('lib', '1.0');
  expect(await run(groups, { ...empty, reviewed: plan.steps })).toMatchObject({ kind: 'stale' });
  formulae.delete('lib');
  const result = await run(groups, { ...empty, reviewed: plan.steps });
  expect(result).toMatchObject({
    results: [
      { outcome: 'verified' },
      { after: { installCommandRan: false }, outcome: 'verified', state: { adopted: true } },
    ],
  });
  expect(writes).toEqual(['install --formula app']);
});

test.each(['alias', 'homebrew/core/real'])(
  'a successful install under another name is uncertain for %s',
  async (name) => {
    const { run } = fixture();
    const groups = { dev: { formulae: [name] } };
    const empty = { handBack: false, managed: {} };
    const plan = await run(groups, empty);
    if (plan.kind !== 'planned') {
      throw new Error('Expected an install');
    }
    expect(await run(groups, { ...empty, reviewed: plan.steps })).toMatchObject({
      results: [{ outcome: 'uncertain', reason: expect.stringContaining('alias') }],
    });
  },
);

test('withdrawal orders a chain by dependents and blocks on incomplete dependency evidence', async () => {
  const { run, formulae, writes, dependencies } = fixture();
  for (const name of ['leaf', 'middle', 'top']) {
    formulae.set(name, '1.0');
  }
  const managed = { 'formula:leaf': owned, 'formula:middle': owned, 'formula:top': owned };
  const gone = { handBack: false, managed };
  expect(await run({}, gone)).toMatchObject({ kind: 'blocked' });
  dependencies('leaf: \nmiddle: leaf\ntop: middle');
  const plan = await run({}, gone);
  if (plan.kind !== 'planned') {
    throw new Error('Expected removal plan');
  }
  expect(plan.steps.map((s) => s.key)).toEqual(['formula:top', 'formula:middle', 'formula:leaf']);
  await run({}, { ...gone, reviewed: plan.steps });
  expect(writes).toEqual([
    'uninstall --formula top',
    'uninstall --formula middle',
    'uninstall --formula leaf',
  ]);
});

const dryInstall = '==> Would install 1 formula:\napp';
const proposedDependency = '==> Would install 1 dependency for app:\nlib';
const upgrade = '==> Would upgrade 1 dependency for app:\nlib';
test.each([
  undefined,
  '',
  'unrecognized',
  '==> Would install 1 formula:',
  `${dryInstall}\n${upgrade}`,
  `${dryInstall}\n${upgrade}\n${dryInstall}\n${upgrade}`,
  `${dryInstall}\n${upgrade} 1.0 -> 2.0`,
])(
  'refuse an unsafe or unknown Homebrew transaction before changing anything (%s)',
  async (output) => {
    const { run, dryRun, writes, checks } = fixture();
    const groups = { tools: { formulae: ['app'] } };
    const empty = { handBack: false, managed: {} };
    const preview = await run(groups, empty);
    if (preview.kind !== 'planned') {
      throw new Error('Expected a plan');
    }
    expect(checks).toEqual([]);
    dryRun(output);
    const result = await run(groups, { ...empty, reviewed: preview.steps });
    expect(writes).toEqual([]);
    expect(result).toMatchObject({ results: [{ outcome: 'failed' }] });
  },
);
test.each([
  dryInstall,
  `${dryInstall}\n${proposedDependency}\n${dryInstall}\n${proposedDependency}`,
  '==> Would install 1 formula:\napp 1.0\n==> Would install 1 dependency for app:\nlib 1.0',
])('only preflight the install that actually runs (%s)', async (output) => {
  const { run, dryRun, writes, checks } = fixture();
  const groups = { tools: { formulae: ['app', 'lib'] } };
  const empty = { handBack: false, managed: {} };
  dryRun(output);
  const preview = await run(groups, empty);
  if (preview.kind !== 'planned') {
    throw new Error('Expected a plan');
  }
  expect(checks).toEqual([]);
  const result = await run(groups, { ...empty, reviewed: preview.steps });
  expect(checks).toEqual(['install --formula app --dry-run']);
  expect(writes).toEqual(['install --formula app']);
  expect(result).toMatchObject({ results: [{ outcome: 'verified' }, { outcome: 'verified' }] });
});
