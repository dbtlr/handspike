import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import type { DriftSnapshot } from '@handspike/api/drift.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';
import type { LiveAgent, RoundTrip, RoundTripOptions } from './round-trip-fixture.js';

// Extracting a combination into a named recipe on a settled Node, between the real Hub and the
// real Agent. The steps' names follow the new grouping, and the Agent moves each kept check to its
// new name, with how it last fared, so nothing runs again and drift keeps its history.

// The fleet's own recipes, a checkout with an environment and an editor registration made of
// files. Every apply appends to `~/applied`, so a test can tell what ran.
const recipes = `recipes:
  checkout:
    inputs: [path]
    steps:
      clone:
        inputs: {DIR: "\${path}"}
        check: 'test -f "$HOME/$DIR/.cloned"'
        apply: 'mkdir -p "$HOME/$DIR" && touch "$HOME/$DIR/.cloned" && echo "clone $DIR" >> "$HOME/applied"'
    expose:
      directory: {value: "\${path}", requires: [clone]}
  environment:
    inputs: [directory]
    steps:
      sync:
        inputs: {DIR: "\${directory}"}
        check: 'test -f "$HOME/$DIR/.venv"'
        apply: |
          test ! -e "$HOME/hold-environment" || exit 1
          touch "$HOME/$DIR/.venv" && echo "sync $DIR" >> "$HOME/applied"
  editor:
    inputs: [directory]
    steps:
      register:
        inputs: {DIR: "\${directory}"}
        check: 'grep -Fxq -- "$DIR" "$HOME/editor-projects"'
        apply: 'echo "$DIR" >> "$HOME/editor-projects" && echo "register $DIR" >> "$HOME/applied"'
  development-project:
    inputs: [path]
    use:
      source: {recipe: checkout, with: {path: "\${path}"}}
    expose:
      source: source.directory
`;

const notes = `  notes:
    recipe: editor
    with: {directory: documents/notes}
`;

const forms = {
  direct: `use:
  api:
    recipe: development-project
    with: {path: projects/api}
    compose:
      env: {recipe: environment, with: {directory: {ref: source}}}
      editor: {recipe: editor, with: {directory: {ref: source}}}
${notes}`,
  extracted: `recipes:
  workstation-project:
    inputs: [path]
    use:
      project:
        recipe: development-project
        with: {path: "\${path}"}
        compose:
          env: {recipe: environment, with: {directory: {ref: source}}}
          editor: {recipe: editor, with: {directory: {ref: source}}}
    expose: {source: project.source}
use:
  api:
    recipe: workstation-project
    with: {path: projects/api}
${notes}`,
};

const direct = {
  clone: 'scripts.step:api.source.clone',
  editor: 'scripts.step:api.editor.register',
  env: 'scripts.step:api.env.sync',
};
const extracted = {
  clone: 'scripts.step:api.project.source.clone',
  editor: 'scripts.step:api.project.editor.register',
  env: 'scripts.step:api.project.env.sync',
};
const notesThing = 'scripts.step:notes.register';
const move = (from: string, to: string) =>
  `scripts.move:${JSON.stringify([from.slice('scripts.step:'.length), to.slice('scripts.step:'.length)])}`;
const moves = [
  move(direct.clone, extracted.clone),
  move(direct.env, extracted.env),
  move(direct.editor, extracted.editor),
];

async function started(options: Omit<RoundTripOptions, 'drift' | 'fleet'> = {}) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': forms.direct,
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-recipe-moves'), {
    ...options,
    drift: true,
    fleet,
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const extract = () => writeFileSync(join(fleet, 'layers/tag-dev/recipes.yaml'), forms.extracted);
  return { extract, trip, ...driver(trip) };
}

function driver(trip: RoundTrip) {
  const cli = () => trip.hub.cli();
  const plan = async () => {
    const answer = await cli().plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const preview = await plan();
    const answer = await cli().apply(preview.digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => trip.hub.record(answer.run).endedAt !== undefined, 'the Hub records the run');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return trip.hub.record(answer.run).operations.map(({ id, status }) => [id, status] as const);
  };
  const applied = () =>
    existsSync(join(trip.agent.home, 'applied'))
      ? readFileSync(join(trip.agent.home, 'applied'), 'utf8').trim().split('\n')
      : [];
  const kept = () => (trip.agent.kept?.all() ?? []).map(({ thing }) => thing);
  const hubDrift = async () => (await cli().state()).drift;
  return { applied, apply, hubDrift, kept, plan };
}

// Fires the Agent's scheduled check-in and gives the drift snapshot its report carried.
async function checkIn(agent: LiveAgent): Promise<DriftSnapshot> {
  const before = agent.sent.length;
  agent.timers.fire('check-in');
  await agent.loop.idle();
  const drift = agent.sent.slice(before).at(-1)?.drift;
  if (drift === undefined) {
    throw new Error('The scheduled check-in reported no drift snapshot.');
  }
  return drift;
}

const settledFirst = async ({ apply, applied }: ReturnType<typeof driver>) => {
  expect((await apply()).every(([, status]) => status === 'completed')).toBe(true);
  expect(applied()).toEqual([
    'clone projects/api',
    'sync projects/api',
    'register projects/api',
    'register documents/notes',
  ]);
};

test('extracting a named recipe on a settled Node moves each check, runs nothing, and survives a restart', async () => {
  const { apply, applied, extract, hubDrift, kept, plan, trip } = await started();
  await settledFirst({ applied, apply, hubDrift, kept, plan });
  expect(await checkIn(trip.agent)).toMatchObject({ omitted: 0, things: [] });

  extract();
  const planned = await plan();
  expect(planned.plan.run.map(({ operation }) => operation.id)).toEqual(moves);
  const text = describePlan(planned.plan).join('\n');
  expect(text).toContain(
    '  move scripts api.project.env.sync: move the kept check of api.env.sync to api.project.env.sync',
  );
  expect(text).not.toMatch(/stop monitoring|install/u);
  expect(await apply()).toEqual(moves.map((id) => [id, 'completed']));
  // Nothing ran on the Node, and every check is kept under its new name.
  expect(applied()).toHaveLength(4);
  expect(kept()).toEqual([extracted.clone, extracted.env, extracted.editor, notesThing].toSorted());
  expect((await plan()).plan.run).toEqual([]);
  expect(await checkIn(trip.agent)).toMatchObject({ omitted: 0, things: [] });
  expect(await hubDrift()).toMatchObject({ omitted: 0, things: [] });

  // The moved checks are kept across a restart of the Agent.
  await trip.stopAgent();
  trip.agent = await trip.restartAgent();
  expect(kept()).toEqual([extracted.clone, extracted.env, extracted.editor, notesThing].toSorted());
  expect(await checkIn(trip.agent)).toMatchObject({ omitted: 0, things: [] });
  expect((await plan()).plan.run).toEqual([]);

  // Drift in one child is named under its new name, and restoring it leaves its siblings alone.
  rmSync(join(trip.agent.home, 'projects/api/.venv'));
  const drifted = await checkIn(trip.agent);
  expect(drifted.things.map(({ thing, outcome }) => [thing, outcome])).toEqual([
    [extracted.env, 'drifted'],
  ]);
  expect((await hubDrift())?.things.map(({ thing }) => thing)).toEqual([extracted.env]);
  expect(await apply()).toEqual([
    [extracted.clone, 'completed'],
    [extracted.env, 'completed'],
  ]);
  expect(applied().slice(4)).toEqual(['sync projects/api']);
  expect(await checkIn(trip.agent)).toMatchObject({ omitted: 0, things: [] });
  expect(await hubDrift()).toMatchObject({ things: [] });
}, 60_000);

test('a drifted check keeps its history through the move, on the Agent and on the Hub', async () => {
  const { apply, applied, extract, hubDrift, kept, plan, trip } = await started();
  await settledFirst({ applied, apply, hubDrift, kept, plan });
  // The environment drifts, and its repair fails until the hold is lifted.
  rmSync(join(trip.agent.home, 'projects/api/.venv'));
  writeFileSync(join(trip.agent.home, 'hold-environment'), '');
  const before = await checkIn(trip.agent);
  expect(before.things.map(({ thing }) => thing)).toEqual([direct.env]);
  const [heard] = (await hubDrift())?.things ?? [];
  expect(heard).toMatchObject({
    outcome: 'drifted',
    since: before.things[0]?.since,
    thing: direct.env,
  });

  extract();
  expect(await apply()).toEqual([
    ...moves.map((id) => [id, 'completed']),
    [extracted.clone, 'completed'],
    [extracted.env, 'failed'],
  ]);
  // Before the Agent checks again, the Hub already names the step by its new name, as first heard.
  expect((await hubDrift())?.things).toEqual([{ ...heard, thing: extracted.env }]);
  // The Agent's next check finds the same drift under the new name, since it was first seen.
  trip.hub.advanceClock(60_000);
  const after = await checkIn(trip.agent);
  expect(after.things).toEqual([{ ...before.things[0], thing: extracted.env }]);
  expect((await hubDrift())?.things).toEqual([{ ...heard, thing: extracted.env }]);

  rmSync(join(trip.agent.home, 'hold-environment'));
  expect(await apply()).toEqual([
    [extracted.clone, 'completed'],
    [extracted.env, 'completed'],
  ]);
  expect(applied().slice(4)).toEqual(['sync projects/api']);
  expect(kept()).toEqual([extracted.clone, extracted.env, extracted.editor, notesThing].toSorted());
}, 60_000);

test('an Agent without moves gets the retirement and a check-first install, and nothing breaks', async () => {
  const older = new Map([...builtInFormulas].filter(([name]) => name !== 'scripts.move'));
  const { apply, applied, extract, hubDrift, kept, plan, trip } = await started({
    formulas: older,
  });
  await settledFirst({ applied, apply, hubDrift, kept, plan });
  extract();
  const planned = await plan();
  expect(planned.plan.held).toEqual([]);
  expect(planned.plan.run.every(({ operation }) => operation.formula === 'scripts.step')).toBe(
    true,
  );
  const ran = await apply();
  expect(ran.every(([, status]) => status === 'completed')).toBe(true);
  expect(ran.map(([id]) => id).toSorted()).toEqual(
    [...Object.values(direct), ...Object.values(extracted)].toSorted(),
  );
  // Each check passed under its new name, so no apply ran here either.
  expect(applied()).toHaveLength(4);
  expect(kept()).toEqual([extracted.clone, extracted.env, extracted.editor, notesThing].toSorted());
  expect((await plan()).plan.run).toEqual([]);
  expect(await checkIn(trip.agent)).toMatchObject({ omitted: 0, things: [] });
}, 60_000);
