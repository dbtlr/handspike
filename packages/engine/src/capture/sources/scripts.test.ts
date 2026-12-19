import { expect, test } from 'vite-plus/test';

import { scriptDigest, scriptStep } from '../../formulas/scripts.js';
import { scriptDefaults, scriptInputs } from '../../layers/scripts.js';
import { captureScripts } from './scripts.js';

const step = scriptInputs.parse({ ...scriptDefaults, name: 'tool', check: 'true', apply: 'true' });
const recorded = {
  name: 'tool',
  check: 'true',
  checkTimeoutSeconds: 30,
  inputs: {},
  outputs: [],
  digest: scriptDigest(step),
};

test('a check the current version kept is reported settled by its digest', () => {
  const row = { thing: 'scripts.step:tool', formula: scriptStep.name, formulaVersion: 2, recorded };
  expect(captureScripts([row], [], new Set())).toMatchObject({
    status: 'captured',
    data: { steps: [{ thing: 'scripts.step:tool', digest: recorded.digest, status: 'settled' }] },
  });
});

test('a check an earlier version kept is unchecked, so the next plan checks it again', () => {
  const row = { thing: 'scripts.step:tool', formula: scriptStep.name, formulaVersion: 1, recorded };
  expect(captureScripts([row], [], new Set())).toMatchObject({
    status: 'captured',
    data: { steps: [{ thing: 'scripts.step:tool', digest: recorded.digest, status: 'unchecked' }] },
  });
});

test('a marker an earlier version left stays a marker, so a withdrawn step can still be retired', () => {
  const row = {
    thing: 'scripts.step:tool',
    formula: scriptStep.name,
    formulaVersion: 1,
    recorded: null,
    unchecked: 'scripts.step version 1 is no longer held',
  };
  expect(captureScripts([row], [], new Set())).toMatchObject({
    status: 'captured',
    data: { steps: [], markers: ['scripts.step:tool'] },
  });
});

test('another formula’s rows are not script checks', () => {
  const row = {
    thing: 'files.file:~/.profile',
    formula: 'files.file',
    formulaVersion: 3,
    recorded,
  };
  expect(captureScripts([row], [], new Set())).toMatchObject({ status: 'absent' });
});
