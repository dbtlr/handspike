import { describePlan } from '@handspike/api/describe.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A recipe step's output, discovered on the Node, reaches a sibling step as an ordinary value. An
// addition waits for the step its reference names. The plan fixes both before anything runs.

// The fleet's own recipes. `write` keeps the version and outputs its bytes in hexadecimal, a value
// that appears nowhere in the Fleet configuration.
const recipes = `recipes:
  stamped:
    inputs: [file, copy, version]
    steps:
      write:
        inputs: {FILE: "\${file}", VERSION: "\${version}"}
        outputs: [stamp]
        check: |
          test -f "$HOME/$FILE" || exit 1
          current=$(cat "$HOME/$FILE") || exit 3
          printf '%s' "$current" | od -An -tx1 | tr -d ' \\n' > "$HANDSPIKE_OUTPUTS/stamp" || exit 3
          test "$current" = "$VERSION" || exit 2
        apply: printf '%s' "$VERSION" > "$HOME/$FILE"
      copy:
        inputs: {STAMP: {step: write, output: stamp}, TARGET: "\${copy}"}
        check: |
          test -f "$HOME/$TARGET" || exit 1
          test "$(cat "$HOME/$TARGET")" = "$STAMP" || exit 2
        apply: printf '%s' "$STAMP" > "$HOME/$TARGET"
    expose:
      file: {value: "\${file}", requires: [write]}
  seen:
    inputs: [file]
    steps:
      mark:
        inputs: {FILE: "\${file}"}
        check: 'test -f "$HOME/$FILE.seen"'
        apply: 'cp "$HOME/$FILE" "$HOME/$FILE.seen"'
`;

const uses = (version: string) => `use:
  tool:
    recipe: stamped
    with: {file: .tool-stamp, copy: .tool-copy, version: "${version}"}
    compose:
      seen: {recipe: seen, with: {file: {ref: file}}}
`;

test('a recipe output flows to its sibling on the Node, and the planned edges hold before and after', async () => {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': uses('2.1'),
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-recipes'), { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  const { agent, hub } = trip;
  const cli = hub.cli();
  const plan = async () => {
    const answer = await cli.plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const preview = await plan();
    const answer = await cli.apply(preview.digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => hub.record(answer.run).endedAt !== undefined, 'the Hub records the run');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return hub.record(answer.run).operations.map(({ id, status }) => [id, status]);
  };
  const first = await plan();
  expect(first.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    ['scripts.step:tool.write', []],
    ['scripts.step:tool.copy', ['scripts.step:tool.write']],
    ['scripts.step:tool.seen.mark', ['scripts.step:tool.write']],
  ]);
  expect(describePlan(first.plan).join('\n')).toContain(
    '    waits for tool.write through recipes.stamped.expose.file › use.tool.compose.seen.with.file',
  );
  expect(describePlan(first.plan).join('\n')).toContain(
    '    waits for tool.write through recipes.stamped.steps.copy.inputs.STAMP',
  );
  expect(await apply()).toEqual([
    ['scripts.step:tool.write', 'completed'],
    ['scripts.step:tool.copy', 'completed'],
    ['scripts.step:tool.seen.mark', 'completed'],
  ]);
  expect(await Bun.file(`${agent.home}/.tool-copy`).text()).toBe('322e31');
  expect(await Bun.file(`${agent.home}/.tool-stamp.seen`).text()).toBe('2.1');
  expect((await plan()).plan.run).toEqual([]);
  // A new version reaches the copy through the output. The graph is the one the Hub planned.
  await Bun.write(`${fleet}/layers/tag-dev/recipes.yaml`, uses('2.2'));
  const edited = await plan();
  expect(edited.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual(
    first.plan.run.map(({ operation }) => [operation.id, operation.requires]),
  );
  expect(await apply()).toEqual([
    ['scripts.step:tool.write', 'completed'],
    ['scripts.step:tool.copy', 'completed'],
    ['scripts.step:tool.seen.mark', 'completed'],
  ]);
  expect(await Bun.file(`${agent.home}/.tool-copy`).text()).toBe('322e32');
  // The derived value stays on the Node: out of the plans, the runs and the kept checks.
  for (const shown of [
    first,
    edited,
    await plan(),
    runStore(hub.database).list(node),
    agent.kept?.all(),
  ]) {
    for (const value of ['322e31', '322e32']) {
      expect(JSON.stringify(shown)).not.toContain(value);
    }
  }
}, 20000);
