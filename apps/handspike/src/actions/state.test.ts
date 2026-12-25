import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { StateAnswer } from '@handspike/api/requests.js';
import { expect, test } from 'vite-plus/test';

import { describeState } from './state.js';

const checkedAt = '2026-12-08T11:59:00.000Z';
const heardAt = '2026-12-08T12:00:00.000Z';

const thing = (
  name: string,
  outcome: 'drifted' | 'unrecognized' | 'unchecked',
  detail: string,
) => ({
  detail,
  formula: 'files.file',
  formulaVersion: 2,
  heardAt,
  outcome,
  since: '2026-12-08T11:00:00.000Z',
  thing: name,
});

const answer = (drift?: StateAnswer['drift']): StateAnswer => ({
  behind: null,
  ...(drift === undefined ? {} : { drift }),
  lastReport: null,
  node: nodeIdentitySchema.parse('node-a'),
  providers: [],
  runs: [],
});

const driftLines = (drift?: StateAnswer['drift']): string[] =>
  describeState(answer(drift)).filter((line) => /drift|holds|more|files\.file/i.test(line));

test('a Node whose drift has not been checked says so', () => {
  expect(driftLines()).toEqual(['Drift has not been checked yet.']);
});

test('an empty snapshot says everything the Agent keeps still holds, as of the check', () => {
  expect(driftLines({ checkedAt, heardAt, omitted: 0, things: [] })).toEqual([
    `Everything the Agent keeps still holds, as of ${checkedAt}.`,
  ]);
});

test('several things are listed with their outcome, when the Hub heard them, and their detail', () => {
  const lines = driftLines({
    checkedAt,
    heardAt,
    omitted: 0,
    things: [
      thing('files.file:a', 'drifted', 'the file differs'),
      thing('files.file:b', 'unchecked', 'cannot read it'),
    ],
  });
  expect(lines).toEqual([
    'Drift (2 things):',
    `  files.file:a drifted, heard ${heardAt}: the file differs`,
    `  files.file:b unchecked, heard ${heardAt}: cannot read it`,
  ]);
});

test('omitted things are counted after the list', () => {
  const lines = driftLines({
    checkedAt,
    heardAt,
    omitted: 5,
    things: [thing('files.file:a', 'unrecognized', 'a shape')],
  });
  expect(lines).toEqual([
    'Drift (6 things):',
    `  files.file:a unrecognized, heard ${heardAt}: a shape`,
    '  and 5 more',
  ]);
});

test('an empty list with omitted things still reports them', () => {
  expect(driftLines({ checkedAt, heardAt, omitted: 2, things: [] })).toEqual([
    'Drift (2 things):',
    '  and 2 more',
  ]);
});

test('lost coverage names the things no longer checked instead of claiming they still hold', () => {
  const lines = describeState(
    answer({
      checkedAt,
      heardAt,
      omitted: 0,
      retired: {
        omitted: 2,
        things: [
          {
            formula: 'brew.formula',
            formulaVersion: 1,
            heardAt,
            since: checkedAt,
            thing: 'brew.formula:jq',
          },
        ],
      },
      things: [],
    }),
  );
  expect(lines.slice(-4)).toEqual([
    `No drift found as of ${checkedAt}.`,
    'Lost coverage (3 things):',
    `  brew.formula:jq: formula retired, no longer checked. The Hub first heard of this at ${heardAt}.`,
    '  and 2 more',
  ]);
  expect(lines.join('\n')).not.toContain('Everything the Agent keeps still holds');
});

test('state distinguishes an update and an undeclared dependency from permission to change it', () => {
  const lines = describeState({
    ...answer(),
    packages: {
      installed: true,
      writable: false,
      otherOwner: true,
      rows: [
        {
          manager: 'brew',
          kind: 'formula',
          name: 'tool',
          versions: ['1'],
          outdated: true,
          declared: false,
          installedByHandspike: false,
          reason: 'dependency',
        },
      ],
    },
  }).join('\n');
  expect(lines).toContain('tool 1');
  expect(lines).toContain('outdated');
  expect(lines).toContain('undeclared');
  expect(lines).toContain('dependency');
  expect(lines).toContain('grant write access or change ownership');
});

test("state lists mise's tools beside Homebrew's, and warns when mise is not writable", () => {
  const lines = describeState({
    ...answer(),
    packages: {
      installed: false,
      writable: false,
      otherOwner: false,
      rows: [],
      mise: {
        installed: true,
        writable: false,
        rows: [
          {
            manager: 'mise',
            name: 'node',
            versions: ['20.1.0', '22.4.1'],
            reason: 'direct',
            outdated: true,
            declared: true,
            installedByHandspike: true,
          },
          {
            manager: 'mise',
            name: 'npm:prettier',
            versions: ['3.3.3'],
            reason: 'unknown',
            declared: false,
            installedByHandspike: false,
          },
        ],
      },
    },
  });
  expect(lines).toContain(
    "mise's folders are not writable. Ask the operator to grant the managed account write access to them.",
  );
  expect(lines).toContain(
    '  mise node 20.1.0 22.4.1 (declared, direct, outdated, installed by Handspike)',
  );
  expect(lines).toContain('  mise npm:prettier 3.3.3 (undeclared, unknown)');
  expect(lines.join('\n')).not.toContain('Homebrew');
});

test('state from a Hub or Agent without mise lists Homebrew alone', () => {
  const lines = describeState({
    ...answer(),
    packages: {
      installed: true,
      writable: true,
      otherOwner: false,
      rows: [
        {
          manager: 'brew',
          kind: 'formula',
          name: 'hello',
          versions: ['2.12.1'],
          outdated: false,
          declared: true,
          installedByHandspike: true,
          reason: 'direct',
        },
      ],
    },
  });
  expect(lines).toContain('  brew formula hello 2.12.1 (declared, direct, installed by Handspike)');
  expect(lines.join('\n')).not.toContain('mise');
});

test("state lists apt's packages with holds and updates, the index's age, and an interrupted dpkg", () => {
  const apt = {
    installed: true,
    refreshedAt: '2026-12-15T23:48:40.000Z',
    interrupted: true,
    rows: [
      {
        manager: 'apt' as const,
        name: 'curl',
        architecture: 'arm64',
        versions: ['8.14.1-2+deb13u7'],
        reason: 'direct' as const,
        outdated: true,
        held: false,
        declared: true,
        installedByHandspike: true,
      },
      {
        manager: 'apt' as const,
        name: 'libc6:armhf',
        architecture: 'armhf',
        versions: ['2.41-12+deb13u6'],
        reason: 'dependency' as const,
        outdated: false,
        held: true,
        declared: false,
        installedByHandspike: false,
      },
    ],
  };
  const homebrew = { installed: false, writable: false, otherOwner: false, rows: [] };
  const lines = describeState({ ...answer(), packages: { ...homebrew, apt } });
  expect(lines).toContain('apt package index last refreshed at 2026-12-15T23:48:40.000Z.');
  expect(lines).toContain(
    'dpkg reports that an earlier run was interrupted. Run sudo dpkg --configure -a on the Node.',
  );
  expect(lines).toContain(
    '  apt curl 8.14.1-2+deb13u7 (declared, direct, outdated, installed by Handspike)',
  );
  expect(lines).toContain('  apt libc6:armhf 2.41-12+deb13u6 (undeclared, dependency, held)');
  const broken = {
    architecture: 'arm64',
    name: 'jq',
    state: 'half-configured',
    version: '1.7.1-6',
  };
  expect(
    describeState({
      ...answer(),
      packages: { ...homebrew, apt: { ...apt, interrupted: false, unfinished: [broken] } },
    }).join('\n'),
  ).toContain('dpkg has not finished installing jq 1.7.1-6 (half-configured)');
  const unknown = describeState({
    ...answer(),
    packages: {
      ...homebrew,
      apt: {
        ...apt,
        refreshedAt: null,
        interrupted: false,
        rows: [{ ...apt.rows[0]!, outdated: undefined }],
      },
    },
  });
  expect(unknown).toContain('apt has no package index on the Node, so every update is unknown.');
  expect(unknown).toContain(
    '  apt curl 8.14.1-2+deb13u7 (declared, direct, update unknown, installed by Handspike)',
  );
});

test('state distinguishes an outdated candidate, the permitted target, a range hold and an unknown answer from drift', () => {
  const row = {
    manager: 'mise' as const,
    name: 'node',
    versions: ['18.1'],
    reason: 'direct' as const,
    declared: true,
    installedByHandspike: false,
  };
  const lines = describeState({
    ...answer(),
    packages: {
      installed: false,
      writable: false,
      otherOwner: false,
      rows: [],
      mise: {
        installed: true,
        writable: true,
        rows: [
          {
            ...row,
            outdated: true,
            candidate: '19',
            update: { status: 'eligible', target: '18.2' },
          },
          {
            ...row,
            name: 'other',
            outdated: true,
            candidate: '19',
            update: { status: 'held', reason: 'outside >=18 <19' },
          },
          { ...row, name: 'third', update: { status: 'unknown', reason: 'lookup failed' } },
        ],
      },
    },
  });
  expect(lines).toContain(
    '  mise node 18.1 (declared, direct, outdated, candidate 19, eligible 18.2)',
  );
  expect(lines).toContain(
    '  mise other 18.1 (declared, direct, outdated, candidate 19, held, outside >=18 <19)',
  );
  expect(lines).toContain('  mise third 18.1 (declared, direct, update unknown, lookup failed)');
});

test('an update that needs the operator is shown, and only once for a Node behind for its version', () => {
  const update = { detail: 'The steps to bring it to 0.5.2 stopped.', state: 'operator' };
  const shown = (state: StateAnswer) =>
    describeState(state).filter((line) => line.includes(update.detail));
  expect(shown({ ...answer(), update })).toEqual([`Update: ${update.detail}`]);
  const behind = {
    detail: `The Agent reports version 0.5.1. ${update.detail}`,
    node: nodeIdentitySchema.parse('node-a'),
    reason: 'not-at-hub-version',
    recordedAt: heardAt,
    since: heardAt,
  } as const;
  expect(shown({ ...answer(), behind, update })).toHaveLength(1);
});

test('a network hold is shown for a Node that is not behind, with what waits for it', () => {
  const detail = 'The network change did not finish. Run verify-network.';
  const networkHold = { detail, operation: 'procedures.step:p.s.route', run: newRunIdentity() };
  const lines = describeState({ ...answer(), networkHold });
  expect(lines).toContain('node-a is not behind.');
  expect(lines).toContain(
    `Network hold for procedures.step:p.s.route. ${detail} Until then every apply and automatic package upgrade waits.`,
  );
  expect(describeState(answer()).join('\n')).not.toContain('Network hold');
});

test('the jobs that no schedule starts are named, and a Node with none says nothing', () => {
  expect(describeState({ ...answer(), unscheduledJobs: ['backup', 'report'] })).toContain(
    'No schedule starts these jobs: backup, report. Review the plan and apply again.',
  );
  expect(describeState(answer()).join('\n')).not.toContain('schedule');
});
