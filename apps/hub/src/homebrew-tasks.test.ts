import type { TaskRequest } from '@handspike/api/tasks.js';
import { expect, test } from 'vite-plus/test';

import { brewTasks } from '../../../examples/inventory/recipes/update.js';

type Package = {
  deprecated?: string;
  disabled?: boolean;
  offer?: string;
  pinned?: boolean;
  versions: string[];
};
const short = (name: string) => name.split('/').at(-1)!;
const offer = () => ({ offer: '2', versions: ['1'] });
function fixture(formulae: Record<string, Package>, casks: Record<string, Package> = {}) {
  const calls: string[] = [];
  const flags = {
    hidden: new Set<string>(),
    list: true,
    moves: {} as Record<string, string>,
    ok: true,
    outdated: true,
    update: true,
    vulns: '',
  };
  const table = (kind: string) => (kind.includes('cask') ? casks : formulae);
  const visible = (kind: string) =>
    Object.entries(table(kind)).filter(([name]) => !flags.hidden.has(name));
  const outdated = (kind: string) =>
    visible(kind)
      .filter(([, p]) => p.offer && !p.disabled && !p.versions.includes(p.offer))
      .map(([name, p]) => ({
        current_version: p.offer,
        name,
        pinned: p.pinned ?? false,
        pinned_version: p.pinned ? p.versions[0] : null,
      }));
  const read = async (args: string[]) => {
    const text = args.join(' ');
    if (args[0] === 'update') {
      calls.push(text);
      return flags.update ? '' : undefined;
    }
    if (args[0] === 'tap') {
      return '';
    }
    if (args[0] === 'outdated') {
      return !flags.outdated
        ? undefined
        : JSON.stringify({ casks: outdated('cask'), formulae: outdated('formula') });
    }
    if (args[0] === 'info') {
      return JSON.stringify({
        casks: visible('cask').map(([name, p]) => ({
          artifacts: [],
          disabled: p.disabled,
          full_token: name,
          outdated: false,
          token: short(name),
          version: p.offer ?? p.versions[0],
        })),
        formulae: visible('formula').map(([name, p]) => ({
          deprecated: Boolean(p.deprecated),
          deprecation_reason: p.deprecated,
          disabled: p.disabled,
          full_name: name,
          outdated: Boolean(p.offer) && !p.disabled,
        })),
      });
    }
    if (!flags.list) {
      return undefined;
    }
    const rows = Object.entries(table(args[1]!));
    if (args.includes('--pinned')) {
      return rows
        .filter(([, p]) => p.pinned)
        .map(([n, p]) => `${short(n)} ${p.versions[0]}`)
        .join('\n');
    }
    return rows
      .map(([n, p]) => (args[2] === '--full-name' ? n : `${short(n)} ${p.versions.join(' ')}`))
      .join('\n');
  };
  const run = brewTasks(() => ({
    read,
    report: async () => flags.vulns,
    upgrade: async (args) => {
      calls.push(args.join(' '));
      const target = Object.entries(table(args[1]!)).find(([name]) => short(name) === args[2])?.[1];
      if (flags.ok && target?.offer) {
        target.versions = [target.offer];
      }
      for (const [name, version] of Object.entries(flags.moves)) {
        formulae[name]!.versions.push(version);
      }
      return flags.ok;
    },
  }));
  return { calls, flags, run };
}
const owned = (...versions: string[]) => ({ adopted: false, sources: ['common'], versions });
const request: TaskRequest = {
  allowApply: true,
  input: {},
  known: {},
  managed: { 'cask:app': owned('1'), 'formula:gh': owned('1'), 'formula:jq': owned('1') },
  name: 'update',
  otherGroups: { mac: {} },
  preview: false,
  schedule: null,
  settings: {},
};
const groups = { common: { formulae: ['gh', 'new'] }, more: { formulae: ['jq'] } };
const plan = async (run: ReturnType<typeof fixture>['run'], change: Partial<TaskRequest>) => {
  const reply = await run(groups, { ...request, ...change });
  return reply.kind === 'items'
    ? Object.fromEntries(reply.items.map((i) => [i.key, i.action ?? (i.held ? i.reason : 'quiet')]))
    : reply;
};

test('selection covers managed formulae, and reaches further only as the agreement allows', async () => {
  const { run } = fixture({ gh: offer(), jq: offer(), local: offer() }, { app: offer() });
  expect(await plan(run, {})).toEqual({ 'formula:gh': 'upgrade', 'formula:jq': 'upgrade' });
  expect(await plan(run, { input: { groups: ['common', 'mac'] } })).toEqual({
    'formula:gh': 'upgrade',
  });
  expect(await plan(run, { input: { casks: ['app'], formulae: ['local'] } })).toEqual({
    'cask:app': 'upgrade',
    'formula:local': expect.stringContaining('Not managed'),
  });
  expect(await plan(run, { input: { all: true }, schedule: 'nightly' })).toEqual({
    'formula:gh': 'upgrade',
    'formula:jq': 'upgrade',
    'formula:local': 'upgrade',
  });
  for (const change of [
    { input: { all: true } },
    { input: { casks: ['app'] }, schedule: 'nightly' },
    { input: { groups: ['comon'] } },
    { input: { all: true, formulae: ['gh'] }, schedule: 'nightly' },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await plan(run, change)).toMatchObject({ kind: 'blocked' });
  }
});

test('current, pinned, missing and unverifiable formulae are told apart', async () => {
  const { flags, run } = fixture({
    gh: { offer: '2', pinned: true, versions: ['1'] },
    jq: { versions: ['1'] },
    'x/tap/odd': { offer: '2', versions: ['1'] },
  });
  flags.hidden.add('x/tap/odd');
  const managed = {
    ...request.managed,
    'formula:gone': owned('1'),
    'formula:x/tap/odd': owned('1'),
  };
  expect(await plan(run, { managed })).toEqual({
    'formula:gh': 'Pinned at 1.',
    'formula:gone': expect.stringContaining('Not installed'),
    'formula:jq': 'quiet',
    'formula:x/tap/odd': expect.stringContaining('unknown'),
  });
});

test('an upgrade whose result was lost leaves the record that matches what is installed', async () => {
  const { run } = fixture({ gh: { versions: ['2'] } });
  const managed = { 'formula:gh': owned('1') };
  expect(await run(groups, { ...request, managed })).toMatchObject({
    items: [{ action: null, key: 'formula:gh', state: owned('2') }],
  });
});

test('metadata refreshes once before a run, never for a preview, and a failure upgrades nothing', async () => {
  const { calls, flags, run } = fixture({ gh: { offer: '2', versions: ['1'] } });
  await plan(run, { preview: true });
  expect(calls).toEqual([]);
  flags.update = false;
  expect(await plan(run, {})).toMatchObject({ kind: 'blocked' });
  flags.update = true;
  flags.list = false;
  expect(await plan(run, {})).toMatchObject({ kind: 'blocked' });
  expect(calls).toEqual(['update', 'update']);
});

const upgrade = (key: string) => ({
  action: 'upgrade',
  before: { candidate: '2', versions: ['1'] },
  key,
  reason: 'x',
});

test('an upgrade verifies the offered version and records what moved with it', async () => {
  const { calls, flags, run } = fixture({
    jq: { versions: ['1'] },
    lib: { versions: ['1'] },
    'x/tap/gh': { offer: '2', versions: ['1'] },
  });
  flags.moves = { jq: '2', lib: '3' };
  const managed = { ...request.managed, 'formula:x/tap/gh': owned('1') };
  const item = upgrade('formula:x/tap/gh');
  expect(await run(groups, { ...request, item, managed })).toEqual({
    kind: 'acted',
    result: {
      after: { upgradeCommandRan: true, versions: ['2'] },
      also: [
        {
          after: { versions: ['1', '2'] },
          before: { versions: ['1'] },
          key: 'formula:jq',
          state: owned('1', '2'),
        },
        { after: { versions: ['1', '3'] }, before: { versions: ['1'] }, key: 'formula:lib' },
      ],
      outcome: 'verified',
      state: owned('2'),
    },
  });
  expect(calls).toEqual(['upgrade --formula gh']);
  // An earlier item already brought this one to its offer.
  expect(await run(groups, { ...request, item, managed })).toMatchObject({
    result: { after: { upgradeCommandRan: false }, outcome: 'verified' },
  });
  expect(calls).toHaveLength(1);
});

test('refusals, local edits and half-finished upgrades never read as verified', async () => {
  const { flags, run } = fixture({ gh: { offer: '2', versions: ['1'] }, lib: { versions: ['1'] } });
  const act = async (item = upgrade('formula:gh')) => run(groups, { ...request, item });
  flags.ok = false;
  flags.moves = { lib: '2' };
  expect(await act()).toMatchObject({
    result: { also: [{ key: 'formula:lib' }], outcome: 'failed' },
  });
  flags.moves = { gh: '1.5' };
  expect(await act()).toMatchObject({ result: { outcome: 'uncertain' } });
  expect(await act()).toMatchObject({
    result: { outcome: 'failed', reason: expect.stringContaining('changed') },
  });
});

test('a cask upgrades by its token', async () => {
  const { calls, run } = fixture({}, { 'x/tap/app': { offer: '2', versions: ['1'] } });
  expect(await run(groups, { ...request, item: upgrade('cask:x/tap/app') })).toMatchObject({
    result: { outcome: 'verified' },
  });
  expect(calls).toEqual(['upgrade --cask app']);
});

test('inspection reports deprecation, and covers only what Homebrew described', async () => {
  const { flags, run } = fixture({
    gh: { versions: ['1'] },
    old: { deprecated: 'is archived', versions: ['1'] },
    'x/tap/odd': { versions: ['1'] },
  });
  flags.hidden.add('x/tap/odd');
  const known = { lifecycle: ['formula:gone', 'formula:x/tap/odd'] };
  const inspect = { ...request, known, name: 'inspect' };
  expect(await run({}, inspect)).toEqual({
    checks: {
      lifecycle: {
        covered: ['formula:gh', 'formula:old', 'formula:gone'],
        findings: [
          {
            id: 'formula:old/deprecated',
            message: 'Deprecated by Homebrew: is archived.',
            severity: 'warning',
            subject: 'formula:old',
          },
        ],
        outcome: 'complete',
        uncovered: ['formula:x/tap/odd'],
      },
    },
    kind: 'checks',
  });
  flags.list = false;
  expect(await run({}, inspect)).toMatchObject({ checks: { lifecycle: { outcome: 'failed' } } });
});

test('the vulnerability lookup needs its setting and leaves unscanned formulae uncovered', async () => {
  const { flags, run } = fixture({
    gh: { versions: ['1'] },
    jq: { versions: ['1'] },
    'x/tap/odd': { versions: ['1'] },
  });
  const inspect = { ...request, name: 'inspect', settings: { vulnerabilityLookup: true } };
  flags.vulns = 'curl: failed';
  expect(await run({}, inspect)).toMatchObject({
    checks: { vulnerabilities: { outcome: 'failed' } },
  });
  flags.vulns = JSON.stringify({
    findings: [
      { formula: 'gh', vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH', summary: 'Bad.' }] },
    ],
    outdated_without_sbom: ['jq'],
    skipped_formulae: ['x/tap/odd'],
    unscanned_formulae: {},
  });
  expect(await run({}, inspect)).toMatchObject({
    checks: {
      vulnerabilities: {
        covered: ['formula:gh'],
        findings: [{ id: 'formula:gh/CVE-1', severity: 'error' }],
        uncovered: ['formula:jq', 'formula:x/tap/odd'],
      },
    },
  });
  const quiet = await run({}, { ...inspect, settings: {} });
  expect(quiet.kind === 'checks' && Object.keys(quiet.checks)).toEqual(['lifecycle']);
});

test('a disabled package is held with that reason, never called current', async () => {
  const gone = { disabled: true, offer: '2', versions: ['1'] };
  const { run } = fixture({ gh: gone }, { app: gone });
  expect(await plan(run, { input: { casks: ['app'], formulae: ['gh'] } })).toEqual({
    'cask:app': expect.stringContaining('Disabled'),
    'formula:gh': expect.stringContaining('Disabled'),
  });
});

test('a failed version lookup is named as the reason, not tap trust', async () => {
  const { flags, run } = fixture({ gh: offer(), jq: offer() });
  flags.outdated = false;
  expect(Object.values(await plan(run, {}))).toEqual([
    'Homebrew could not report available versions.',
    'Homebrew could not report available versions.',
  ]);
});
