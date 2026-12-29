import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyPlan, cancelWork, planChanges, runTask } from '@handspike/service/operator.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, test } from 'vite-plus/test';

import { dropped, packages } from './packages.fixture.js';

const ended = async (w: Awaited<ReturnType<typeof packages>>) => {
  await w.settledAll();
  return w.attempts();
};

test('a removal reaches a Node that was away, after two edits and without reinstalling', async () => {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  expect((await w.apply()).outcome).toBe('verified');
  await w.disconnect();
  w.want('jq', 'ripgrep');
  const preview = await w.plan();
  expect(preview).toMatchObject({ reason: expect.stringContaining('not connected'), steps: [] });
  const attempt = await applyPlan(w.state, 'sample', preview.planId!);
  expect(attempt).toMatchObject({ finishedAt: null, outcome: 'owed', steps: [] });
  const update = { input: {}, preview: false, task: 'update' };
  await runTask(w.state, 'sample', update);
  // The second edit drops ripgrep again and also jq, which was still wanted at the request.
  w.want('fd');
  await w.restart();
  expect(w.actions()).toEqual(['install jq', 'install zellij']);
  await w.connect(true, true);
  expect((await ended(w)).at(-1)).toMatchObject({
    outcome: 'verified',
    planId: preview.planId,
    steps: [
      { action: 'install', key: 'fd' },
      { action: 'uninstall', key: 'jq' },
      { action: 'uninstall', key: 'zellij' },
    ],
  });
  await expect
    .poll(w.actions)
    .toEqual([
      'install jq',
      'install zellij',
      'install fd',
      'uninstall jq',
      'uninstall zellij',
      'upgrade fd',
    ]);
  expect(w.installed()).toEqual(['fd']);
  expect(await w.plan()).toMatchObject({ planId: null, steps: [{ action: null, key: 'fd' }] });
});

test('an apply outlives its connection, and the Hub records the result it kept', async () => {
  const w = await packages('a', 'slow', 'z');
  await w.connect(true, true);
  const request = Promise.allSettled([w.apply()]);
  await expect.poll(w.actions).toEqual(['install a', 'install slow']);
  await w.restartHub();
  await request;
  expect(await w.attempts()).toMatchObject([{ outcome: 'owed' }]);
  w.on('go');
  expect(await ended(w)).toMatchObject([
    { outcome: 'verified', steps: [{ key: 'a' }, { key: 'slow' }, { key: 'z' }] },
  ]);
  expect(w.actions()).toEqual(['install a', 'install slow', 'install z']);
  expect(await w.plan()).toMatchObject({ planId: null });
});

test('an apply with a lost result adopts what it did, names it, and finishes the rest', async () => {
  const w = await packages('a', 'gone', 'slow', 'z');
  await w.connect(true, true);
  const request = w.apply();
  await expect.poll(w.actions).toEqual(['install a', 'install gone', 'install slow']);
  await w.disconnect();
  expect((await request).outcome).toBe('owed');
  w.want('a', 'slow', 'z');
  w.on('go');
  await w.connect(true, true);
  const note = 'An earlier install was sent and its result was lost.';
  expect(await ended(w)).toMatchObject([
    {
      outcome: 'uncertain',
      steps: [
        { action: 'install', key: 'gone', outcome: 'uncertain' },
        { action: 'adopt', key: 'a', outcome: 'verified', reasonForOutcome: note },
        { action: 'adopt', key: 'slow', outcome: 'verified', reasonForOutcome: note },
        { action: 'install', key: 'z', outcome: 'verified', reasonForOutcome: note },
      ],
    },
  ]);
});

test('a step found done after a lost result is verified without a claim about its cause', async () => {
  const w = await packages('slow');
  w.on('go');
  await w.connect(true, true);
  await w.apply();
  w.off('go');
  writeFileSync(join(w.dir, 'installed.json'), '[]');
  const request = w.apply();
  await expect.poll(w.actions).toEqual(['install slow', 'install slow']);
  await w.disconnect();
  await request;
  w.on('go');
  await w.connect(true, true);
  const last = (await ended(w)).at(-1);
  expect(last).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'install', attribution: 'unconfirmed', key: 'slow', outcome: 'verified' }],
  });
  expect(last).not.toHaveProperty('needsReview');
  expect(await w.plan()).not.toHaveProperty('exact');
});

test('a lost step that an edit no longer wants is not recorded as done', async () => {
  const w = await packages('a', 'p');
  await w.connect(true, true);
  await w.apply();
  w.want('a');
  w.on('before-uninstall');
  const request = w.apply();
  await expect.poll(w.actions).toContain('uninstall p');
  await w.disconnect();
  await request;
  w.off('before-uninstall');
  w.want('a', 'new', 'p'); // Keep p after all, and add another one.
  await w.connect(true, true);
  const last = (await ended(w)).at(-1)!;
  expect(last).toMatchObject({
    outcome: 'uncertain',
    steps: [
      { action: 'uninstall', key: 'p', outcome: 'uncertain' },
      { action: null, key: 'a' },
      { action: 'install', key: 'new', outcome: 'verified' },
    ],
  });
  expect(last.steps[0]).not.toHaveProperty('after');
  expect(w.installed()).toEqual(['a', 'p', 'new']);
});

test('an edit before the first send does not make a lost step uncertain', async () => {
  const w = await packages('p');
  await w.connect(true, true);
  await w.apply();
  writeFileSync(join(w.dir, 'installed.json'), '[]');
  await w.disconnect();
  await w.apply(); // Owed, without steps.
  w.want('p', 'q');
  w.on('hold-install');
  await w.connect(true, true);
  await expect.poll(w.actions).toEqual(['install p', 'install p']);
  await w.disconnect();
  w.off('hold-install');
  await w.connect(true, true);
  expect((await ended(w)).at(-1)).toMatchObject({
    outcome: 'verified',
    steps: [
      { action: 'install', attribution: 'unconfirmed', key: 'p', outcome: 'verified' },
      { action: 'install', key: 'q', outcome: 'verified' },
    ],
  });
});

test('an undone edit does not turn a step that never ran into one that is done', async () => {
  const w = await packages('p');
  await w.connect(true, true);
  await w.apply();
  writeFileSync(join(w.dir, 'installed.json'), '[]');
  w.on('hold-install'); // The install is done, but its result does not arrive.
  const request = w.apply();
  await expect.poll(w.installed).toEqual(['p']);
  await w.disconnect();
  await request;
  w.off('hold-install');
  w.want('q');
  w.on('hold-plan');
  await w.connect(true, true);
  await expect.poll(() => w.has('planning')).toBe(true); // The Hub plans: uninstall p, install q.
  w.off('planning');
  w.on('pass-plan');
  await expect.poll(() => w.has('planning')).toBe(true); // The Node checks before it acts.
  expect((await w.attempts()).at(-1)?.steps).toHaveLength(2);
  writeFileSync(join(w.dir, 'installed.json'), '["p","q"]'); // That makes the plan stale.
  w.want('p'); // Keep p after all.
  w.off('hold-plan');
  expect((await ended(w)).at(-1)).toMatchObject({
    outcome: 'uncertain',
    steps: [{ action: 'uninstall', key: 'p', outcome: 'uncertain' }],
  });
  expect(w.actions()).toEqual(['install p', 'install p']);
});

test('a second lost result ends an apply without another plan', async () => {
  const w = await packages('slow');
  await w.connect(true, true);
  const request = w.apply();
  await expect.poll(w.actions).toHaveLength(1);
  await w.disconnect();
  await request;
  await w.connect(true, true);
  await expect.poll(w.actions).toEqual(['install slow', 'adopt slow']);
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([
    { outcome: 'uncertain', reason: 'The result was lost twice.' },
  ]);
  expect(w.actions()).toHaveLength(2);
});

test('a later apply never turns an owed handback into an uninstall', async () => {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  await w.apply();
  await w.disconnect();
  w.want('jq');
  const replaced = await w.apply();
  await w.apply(true);
  w.want('fd', 'jq');
  await w.apply();
  await w.connect(true, true);
  const [, first, handBack, last] = await ended(w);
  expect(first).toMatchObject({ outcome: 'cancelled', planId: replaced.planId });
  expect(handBack?.steps.filter((s) => s.action)).toMatchObject([{ action: 'hand-back' }]);
  expect(last?.steps.filter((s) => s.action)).toMatchObject([{ action: 'install', key: 'fd' }]);
  expect(w.installed()).toEqual(['jq', 'zellij', 'fd']);
});

test('a reviewed plan that waits for a busy Hub keeps its exact steps and its stale check', async () => {
  const w = await packages('jq');
  Object.assign(w.config.recipes, { other: w.config.recipes.sample });
  w.save();
  writeFileSync(w.source.replace('sample', 'other'), readFileSync(w.source));
  await w.connect(true, true);
  const { planId } = await w.plan();
  Object.assign(w.config.recipes, { other: { groups: { x: { input: { items: ['slow'] } } } } });
  w.save();
  const blocker = (await planChanges(w.state, 'other')).entries[0]!;
  const first = applyPlan(w.state, 'other', blocker.planId!);
  await expect.poll(w.actions).toEqual(['install slow']);
  const second = applyPlan(w.state, 'sample', planId!);
  await expect.poll(async () => (await w.attempts()).length).toBe(1);
  w.want('jq', 'unseen');
  w.on('go');
  expect((await first).outcome).toBe('verified');
  expect(await second).toMatchObject({ needsReview: true, outcome: 'stale' });
  expect(w.actions()).toEqual(['install slow']);
});

test('the CLI lists and cancels owed work with the structured results', async () => {
  const w = await packages('jq');
  const { planId } = await w.apply();
  const cli = async (...argv: string[]) => {
    const process = mockProcess({ argv: [...argv, '--state', w.state, '--recipe', 'sample'] });
    expect(await handspike.run({ process }), process.stderr.text).toBe(0);
    return JSON.parse(process.stdout.text);
  };
  const owed = (await cli('history', '--owed')).entries;
  expect(owed).toMatchObject([{ kind: 'apply', outcome: 'owed', planId }]);
  expect(await cli('cancel', '--id', planId)).toMatchObject({
    entries: [{ outcome: 'cancelled', planId }],
    recipe: 'sample',
  });
  await expect(cancelWork(w.state, 'sample', { id: planId })).rejects.toThrow(/may still be owed/u);
  await w.connect(true, true);
  expect(w.actions()).toEqual([]);
});

test('a refused handback stops the later apply that would remove what it keeps', async () => {
  const w = await dropped();
  await w.apply(true); // "Keep zellij": the handback is owed.
  w.want('jq', 'fd');
  await w.apply(); // A later normal apply, for fd, is owed behind it.
  w.on('block-once'); // The first plan on return answers { blocked }, the next one works.
  await w.connect(true, true);
  await w.settledAll();
  expect(w.installed()).toContain('zellij');
});
test('a handback whose result is lost twice stops the later apply too', async () => {
  const w = await dropped();
  await w.apply(true);
  w.want('jq', 'fd');
  await w.apply();
  w.on('hold-hand-back');
  const releases = () => w.actions().filter((a) => a.startsWith('hand-back')).length;
  await w.connect(true, true);
  await expect.poll(releases).toBe(1);
  await w.connect(true, true); // The Agent restarts, twice.
  await expect.poll(releases).toBe(2);
  await w.connect(true, true);
  await w.settledAll();
  expect(w.installed()).toContain('zellij');
});

test.each([[['a', 'b', 'fd']], [['a', 'fd']]])(
  'a lost handback with nothing left to release lets the later apply run (selected again: %j)',
  async (selected) => {
    const w = await packages('a', 'b');
    await w.connect(true, true);
    await w.apply();
    w.want();
    w.on('before-hand-back');
    const request = w.apply(true);
    await expect.poll(w.actions).toContain('hand-back a');
    await w.disconnect();
    await request;
    w.want(...selected);
    await w.apply(); // A later normal apply is owed behind the handback.
    w.off('before-hand-back');
    await w.connect(true, true);
    const [, handBack, later] = await ended(w);
    expect(handBack).toMatchObject({ outcome: 'uncertain' });
    expect(later).toMatchObject({ outcome: 'verified' });
    expect(w.installed()).toEqual(['a', 'b', 'fd']);
  },
);

test.each([[['b', 'fd']], [['fd']]])(
  'a lost handback that a new plan leaves out still stops the later apply (selected: %j)',
  async (selected) => {
    const w = await packages('a', 'b');
    const plan = "reason:want.has(key)?'selected':'dropped'}})";
    writeFileSync(
      w.source,
      w.text.replace(plan, `${plan}.filter(s=>!handBack||s.key!=='a'||!existsSync(f('omit')))`),
    );
    await w.connect(true, true);
    await w.apply();
    w.want();
    w.on('before-hand-back');
    const request = w.apply(true);
    await expect.poll(w.actions).toContain('hand-back a');
    await w.disconnect();
    await request;
    w.want(...selected);
    await w.apply(); // It would uninstall a, which is still managed.
    w.off('before-hand-back');
    w.on('omit');
    await w.connect(true, true);
    const [, handBack, later] = await ended(w);
    expect(handBack).toMatchObject({ outcome: 'uncertain' });
    expect(later).toMatchObject({ outcome: 'cancelled', steps: [] });
    expect(w.installed()).toEqual(['a', 'b']);
  },
);

test('a handback that the Node reports as uncertain stops the later apply, whatever its reason', async () => {
  const w = await dropped();
  const reason = 'The result was lost, and the workspace has changed since. Check the Node.';
  const first = "if(action==='install') write";
  const answer = `if(action==='hand-back') return {outcome:'uncertain',reason:'${reason}'}`;
  writeFileSync(w.source, w.text.replace(first, `${answer}\n  ${first}`));
  await w.apply(true);
  w.want('jq', 'fd');
  await w.apply();
  await w.connect(true, true);
  const [, handBack, later] = await ended(w);
  expect(handBack?.steps).toContainEqual(
    expect.objectContaining({ key: 'zellij', outcome: 'uncertain', reasonForOutcome: reason }),
  );
  expect(later).toMatchObject({ outcome: 'cancelled' });
  expect(w.installed()).toEqual(['jq', 'zellij']);
});

test('a handback replaces an older apply at once, although the Node is already at work', async () => {
  const w = await dropped();
  await w.update(); // Older owed work of the same Node. It can take half an hour.
  await w.apply(); // The removal is owed.
  const handBack = await w.plan(true);
  w.on('hold-upgrade');
  await w.connect(true, true);
  await expect.poll(() => w.actions().at(-1)).toBe('upgrade jq');
  const keep = applyPlan(w.state, 'sample', handBack.planId!);
  await expect.poll(async () => (await w.attempts()).length).toBe(3);
  await Bun.sleep(1000);
  w.off('hold-upgrade');
  await keep;
  expect(w.installed()).toContain('zellij');
});

test('a package selected again while the Node plans is not uninstalled', async () => {
  const w = await dropped();
  await w.apply();
  w.on('hold-plan');
  await w.connect(true, true);
  await expect.poll(() => w.has('planning')).toBe(true);
  w.want('jq', 'zellij'); // Saved before anything was sent to change the Node.
  w.off('hold-plan');
  await w.settledAll();
  expect(w.installed()).toContain('zellij');
});

test('input that the recipe rejects keeps the work owed until it is repaired', async () => {
  const w = await dropped();
  await w.apply();
  await w.update();
  Object.assign(w.config.recipes.sample, { groups: { common: { input: { items: 'jq' } } } });
  w.save(); // "items" is a string instead of a list.
  await w.connect(true, true);
  await Bun.sleep(500);
  w.want('jq');
  await w.sweep();
  expect(w.installed()).toEqual(['jq']);
});

test('a reviewed plan keeps its exact steps while an earlier entry holds up its recipe', async () => {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  await w.apply();
  w.want('fd', 'jq', 'zellij');
  const reviewed = await w.plan();
  writeFileSync(w.source, 'export default (');
  await w.update();
  expect(await applyPlan(w.state, 'sample', reviewed.planId!)).toMatchObject({ outcome: 'owed' });
  writeFileSync(w.source, w.text);
  w.want('fd', 'jq');
  await w.sweep();
  expect((await w.attempts()).at(-1)?.outcome).toBe('stale');
});

test('a reviewed plan waits for an invalid workspace, then runs only if the repair changed nothing', async () => {
  const w = await packages('jq');
  await w.connect(true, true);
  const applyBroken = async () => {
    const { planId } = await w.plan();
    writeFileSync(join(w.fleet, 'fleet.json'), '{');
    const attempt = await applyPlan(w.state, 'sample', planId!);
    expect(attempt).toMatchObject({ outcome: 'owed', reason: expect.stringContaining('invalid') });
  };
  await applyBroken();
  expect(w.actions()).toEqual([]);
  w.want('jq');
  await w.sweep();
  expect((await w.attempts()).at(-1)?.outcome).toBe('verified');
  w.want('fd', 'jq');
  await applyBroken();
  w.want('jq', 'ripgrep');
  await w.sweep();
  expect((await w.attempts()).at(-1)?.outcome).toBe('stale');
  expect(w.actions()).toEqual(['install jq']);
});

test('a plan collects a pending result but starts no owed work', async () => {
  const w = await packages('jq');
  await w.connect(true, true);
  await w.apply();
  await w.update();
  w.on('hold-upgrade');
  const mine = expect(w.update()).rejects.toThrow();
  await expect.poll(() => w.actions().filter((a) => a === 'upgrade jq').length).toBe(2);
  const later = Promise.allSettled([w.update()]);
  await expect.poll(async () => (await w.runs()).length).toBe(3);
  const path = join(w.state, 'runs-sample.jsonl');
  chmodSync(path, 0o400);
  w.off('hold-upgrade');
  await mine;
  await later;
  chmodSync(path, 0o600);
  await w.plan();
  expect((await w.runs()).map((r) => r.outcome)).toEqual(['verified', 'verified', 'owed']);
  expect(w.actions().filter((a) => a === 'upgrade jq')).toHaveLength(2);
});
