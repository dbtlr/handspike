import { expect, test } from 'vite-plus/test';

import { brewChanges } from '../../../examples/inventory/recipes/manage.js';

function fixture() {
  const formulae = new Map([
    ['tool', '1.0'],
    ['local', '2.0'],
  ]);
  const writes: string[] = [];
  let refuse = false;
  let incomplete = false;
  const run = brewChanges(() => ({
    async read(args) {
      const [cmd, kind, mode] = args;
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
      writes.push(args.join(' '));
      if (refuse) {
        return undefined;
      }
      if (cmd === 'install') {
        formulae.set(mode!, '1.0');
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
  await expect(run({ bad: { formulae: ['--force'] } }, request)).rejects.toThrow();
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
