import { nodeIdentitySchema } from '@handspike/api/identity.js';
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

test('an empty snapshot says everything handspike reached still holds, as of the check', () => {
  expect(driftLines({ checkedAt, heardAt, omitted: 0, things: [] })).toEqual([
    `Everything handspike reached still holds, as of ${checkedAt}.`,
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
