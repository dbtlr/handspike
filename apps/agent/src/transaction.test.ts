// A recipe whose native tool carries out all steps as one transaction.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { cancelWork } from '@handspike/service/operator.js';
import { expect, test } from 'vite-plus/test';

import { changeSetup } from './loopback.fixture.js';

/** The file `answer` holds what the transaction returns, and `ran` how often it was asked. */
async function transactionSetup(confirms = true) {
  const w = await changeSetup();
  const [inventory] = w.sourceText.split('\nimport {defineChanges}');
  const answer = (value: object) =>
    writeFileSync(join(w.dir, 'answer.json'), JSON.stringify(value));
  writeFileSync(
    w.source,
    `${inventory}
import {defineChanges} from '@handspike/api/recipe.js'
import {appendFileSync,existsSync,readFileSync} from 'node:fs'
export const changes=defineChanges({
 input:z.strictObject({label:z.string()}), state:z.string(),
 async plan({managed}){ return ['a','b','c'].map(key=>({key,action:managed[key]?null:'install',before:null,reason:'selected'})) },
 async applyAll(steps){
  appendFileSync(${JSON.stringify(join(w.dir, 'ran'))},steps.map(s=>s.key).join('')+'\\n')
  const answer=JSON.parse(readFileSync(${JSON.stringify(join(w.dir, 'answer.json'))},'utf8'))
  while(existsSync(${JSON.stringify(join(w.dir, 'hold'))})) await Bun.sleep(20)
  return answer
 }${confirms ? ',\n async confirm(){ return [] }' : ''}
})`,
  );
  const ran = async () => {
    const file = Bun.file(join(w.dir, 'ran'));
    return (await file.exists()) ? (await file.text()).trim().split('\n') : [];
  };
  await w.connect(true, true);
  return { ...w, answer, ran };
}
const verified = (key: string) => ({ after: 'now', key, outcome: 'verified', state: `s-${key}` });
const failed = (key: string) => ({ key, outcome: 'failed', reason: 'Its script failed.' });

test('history keeps every result of a transaction that failed in the middle', async () => {
  const w = await transactionSetup();
  w.answer({ kind: 'applied', results: [verified('a'), failed('b'), verified('c')] });
  expect(await w.apply((await w.preview()).planId)).toMatchObject({
    outcome: 'partial',
    steps: [
      { after: 'now', key: 'a', outcome: 'verified' },
      { key: 'b', outcome: 'failed', reasonForOutcome: 'Its script failed.' },
      { after: 'now', key: 'c', outcome: 'verified' },
    ],
  });
  // The state of the step after the failed one is saved too, so only `b` is left.
  expect((await w.preview()).steps).toMatchObject([
    { action: null, key: 'a' },
    { action: 'install', key: 'b' },
    { action: null, key: 'c' },
  ]);
  expect(await w.ran()).toEqual(['abc']);
});

test('a transaction that would do something else ends for a new review and says why', async () => {
  const w = await transactionSetup();
  w.answer({ kind: 'stale', reason: 'It would also remove base.' });
  expect(await w.apply((await w.preview()).planId)).toMatchObject({
    needsReview: true,
    outcome: 'stale',
    reason: 'It would also remove base.',
    steps: [{ outcome: 'unattempted' }, { outcome: 'unattempted' }, { outcome: 'unattempted' }],
  });
  expect(await w.ran()).toEqual(['abc']);
});

test('a transaction that cannot start is refused without asking for a review', async () => {
  const w = await transactionSetup();
  w.answer({ kind: 'blocked', reason: 'Another package tool is working.' });
  const attempt = await w.apply((await w.preview()).planId);
  expect(attempt).toMatchObject({
    outcome: 'refused',
    reason: 'Another package tool is working.',
    steps: [{ outcome: 'unattempted' }, { outcome: 'unattempted' }, { outcome: 'unattempted' }],
  });
  expect(attempt.needsReview).toBeUndefined();
});

test('without exact review, owed work plans once more after a transaction that differs', async () => {
  const w = await transactionSetup(false);
  w.answer({ kind: 'stale', reason: 'It would also remove base.' });
  const { planId } = await w.preview();
  await w.disconnect();
  expect((await w.apply(planId)).outcome).toBe('owed');
  await w.connect(true, true);
  await expect
    .poll(async () => (await w.history()).entries.at(-1), { timeout: 10_000 })
    .toMatchObject({ needsReview: true, outcome: 'stale', reason: 'It would also remove base.' });
  expect(await w.ran()).toEqual(['abc', 'abc']);
});

test('a refusal that arrives after a reconnect ends the attempt too, and nothing runs again', async () => {
  const w = await transactionSetup();
  w.answer({ kind: 'stale', reason: 'It would also remove base.' });
  writeFileSync(join(w.dir, 'hold'), '');
  const request = Promise.allSettled([w.apply((await w.preview()).planId)]);
  await expect.poll(w.ran).toEqual(['abc']);
  await w.restartHub();
  await request;
  w.answer({ kind: 'applied', results: [verified('a'), verified('b'), verified('c')] });
  rmSync(join(w.dir, 'hold'));
  await expect
    .poll(async () => (await w.history()).entries.at(-1), { timeout: 10_000 })
    .toMatchObject({ needsReview: true, outcome: 'stale', reason: 'It would also remove base.' });
  expect(await w.ran()).toEqual(['abc']);
});

const outside = 'Outside the review: base (half-configured).';
test('an attempt that verified its steps is partial when something else differs afterwards', async () => {
  const w = await transactionSetup();
  const results = [verified('a'), verified('b'), verified('c')];
  w.answer({ kind: 'applied', reason: outside, results });
  expect(await w.apply((await w.preview()).planId)).toMatchObject({
    outcome: 'partial',
    reason: outside,
    steps: [{ outcome: 'verified' }, { outcome: 'verified' }, { outcome: 'verified' }],
  });
  expect((await w.preview()).steps.every((step) => step.action === null)).toBe(true);
});

test('a cancelled attempt keeps the reason of its transaction after the one of the withdrawal', async () => {
  const w = await transactionSetup();
  const results = [verified('a'), verified('b'), verified('c')];
  w.answer({ kind: 'applied', reason: outside, results });
  writeFileSync(join(w.dir, 'hold'), '');
  const { planId } = await w.preview();
  const request = w.apply(planId);
  await expect.poll(w.ran).toEqual(['abc']);
  await cancelWork(w.state, 'sample', { id: planId! });
  rmSync(join(w.dir, 'hold'));
  expect(await request).toMatchObject({
    outcome: 'cancelled',
    reason: expect.stringMatching(/^Cancelled by an operator\. Outside the review: base/u),
  });
});
