import { readdirSync, unlinkSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// The example from docs/fleet-configuration.md. Renaming view to copy below also
// exercises a consumer that sorts before its producer in the Agent's kept store.
const example = `version:
  inputs:
    VERSION: "\${tool.version}"
  outputs: [location]
  check: |
    file="$HOME/.tool-version"
    test -f "$file" || exit 1
    printf '%s' "$file" > "$HANDSPIKE_OUTPUTS/location" || exit 3
    current=$(cat "$file") || exit 3
    test "$current" = "$VERSION" || exit 2
  apply: |
    printf '%s\\n' "$VERSION" > "$HOME/.tool-version"
view:
  inputs:
    SOURCE: {step: version, output: location}
  check: |
    test -f "$HOME/.tool-view" || exit 1
    cmp -s "$SOURCE" "$HOME/.tool-view"
    case $? in
      0) exit 0 ;;
      1) exit 2 ;;
      *) exit 3 ;;
    esac
  apply: |
    cp "$SOURCE" "$HOME/.tool-view"
`;

async function fixture(scripts: string) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/variables.yaml': 'tool: {version: "2.1"}',
    'layers/tag-dev/scripts.yaml': scripts,
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-scripts'), { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  const { agent, hub } = trip;
  const cli = hub.cli();
  const runs = () => runStore(hub.database).list(node);
  const behind = () => behindStore(hub.database).get(node);
  const plan = async () => {
    const answer = await cli.plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const answer = await cli.apply((await plan()).digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(
      () => hub.record(answer.run).endedAt !== undefined,
      'the Hub records the end of the run',
    );
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return hub.record(answer.run).operations;
  };
  const settled = async () =>
    until(() => behind() === undefined, 'the apply clears the Node', 3000);
  const schedule = async () => {
    trip.agent.timers.fire('check-in');
    await trip.agent.loop.idle();
    return (await cli.state()).drift;
  };
  return {
    agent,
    apply,
    behind,
    cli,
    edit: (text: string) => writeFileSync(join(fleet, 'layers/tag-dev/scripts.yaml'), text),
    hub,
    plan,
    runs,
    schedule,
    settled,
    trip,
  };
}

test('the Fleet example converges, then a changed consumer gets a fresh value from its settled producer', async () => {
  const { agent, apply, plan, runs, schedule, settled } = await fixture(example);
  const file = join(agent.home, '.tool-view');
  expect((await plan()).plan.run.map((row) => row.operation.requires)).toEqual([
    [],
    ['scripts.step:version'],
  ]);
  await schedule();
  expect(existsSync(file)).toBe(false);
  expect(runs()).toHaveLength(0);
  expect(await apply()).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  await settled();
  expect(readFileSync(file, 'utf8')).toBe('2.1\n');
  expect((await plan()).plan.run).toEqual([]);
  writeFileSync(file, 'local change');
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'drifted', thing: 'scripts.step:view' },
  ]);
  expect(runs()).toHaveLength(1);
  expect(await apply()).toMatchObject([
    { detail: 'already holds', status: 'completed' },
    { status: 'completed' },
  ]);
  await settled();
  expect(readFileSync(file, 'utf8')).toBe('2.1\n');
  expect(JSON.stringify(agent.kept?.all())).not.toContain(agent.home);
  expect(JSON.stringify(runs())).not.toContain(agent.home);
  expect((await plan()).plan.run).toEqual([]);
}, 15000);

test('only explicit absence runs down, retires monitoring and checks again on a later apply', async () => {
  const { agent, apply, edit, hub, plan, runs, schedule, settled } = await fixture(example);
  await apply();
  await settled();
  const version = join(agent.home, '.tool-version');
  const downs = join(agent.home, 'downs');
  edit('{}');
  expect((await plan()).plan.changes.map((change) => change.detail).toSorted()).toEqual([
    'stop monitoring version',
    'stop monitoring view',
  ]);
  await schedule();
  expect(readFileSync(version, 'utf8')).toBe('2.1\n');
  expect(runs()).toHaveLength(1);
  expect(await apply()).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  await settled();
  expect(agent.kept?.all()).toEqual([]);
  expect(readFileSync(version, 'utf8')).toBe('2.1\n');
  expect((await plan()).plan.run).toEqual([]);

  edit(`version:
  state: absent
  inputs: {EXPECTED: '.tool-version'}
  outputs: [location]
  check: |
    test -f "$EXPECTED" || exit 1
    printf '%s' "$EXPECTED" > "$HANDSPIKE_OUTPUTS/location"
    exit 2
  down: |
    test "$EXPECTED" = "$location" || exit 3
    mv "$location" old && echo done >> downs
`);
  expect((await plan()).plan.changes).toMatchObject([
    { action: 'remove', detail: expect.stringContaining('down') },
  ]);
  expect(await apply()).toMatchObject([{ status: 'completed' }]);
  await settled();
  expect(agent.kept?.all().map((row) => row.thing)).not.toContain('scripts.step:version');
  expect(existsSync(version)).toBe(false);
  expect(await apply()).toMatchObject([{ detail: 'already holds', status: 'completed' }]);
  await settled();
  expect(readFileSync(downs, 'utf8')).toBe('done\n');
  writeFileSync(version, 'back');
  hub.advanceClock(450_000);
  expect((await schedule())?.things.map((row) => row.thing)).not.toContain('scripts.step:version');
  expect(readFileSync(version, 'utf8')).toBe('back');
  expect(await apply()).toMatchObject([{ status: 'completed' }]);
  await settled();
  expect(readFileSync(downs, 'utf8')).toBe('done\ndone\n');
}, 15000);

test('withdrawing the consumer and explicitly removing the producer retires both checks', async () => {
  const { agent, apply, edit, plan, schedule, settled } = await fixture(example);
  await apply();
  await settled();
  edit(`version:
  state: absent
  check: test -f .tool-version || exit 1; exit 2
  down: rm .tool-version
`);
  expect((await plan()).plan.changes).toContainEqual(
    expect.objectContaining({ detail: 'stop monitoring view', item: 'view' }),
  );
  await apply();
  await settled();
  expect(agent.kept?.all()).toEqual([]);
  expect(existsSync(join(agent.home, '.tool-version'))).toBe(false);
  expect(readFileSync(join(agent.home, '.tool-view'), 'utf8')).toBe('2.1\n');
  expect((await schedule())?.things).toEqual([]);
  expect((await schedule())?.things).toEqual([]);
  expect((await plan()).plan.changes.map((row) => row.item)).toEqual(['version']);
}, 15000);

test('withdrawal retires a refused check even after restart and leaves its resource alone', async () => {
  const { apply, edit, plan, schedule, settled, trip } = await fixture(`mark:
  inputs: {API_TOKEN_FILE: ".config/tool/path"}
  check: test -f .mark
  apply: touch .mark
  down: touch down-ran
`);
  await apply();
  await settled();
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'unchecked', thing: 'scripts.step:mark' },
  ]);
  expect((await plan()).plan.run).toHaveLength(1);
  edit('{}');
  const retirement = [{ detail: 'stop monitoring mark' }];
  expect((await plan()).plan.changes).toMatchObject(retirement);
  await trip.stopAgent();
  const restarted = await trip.restartAgent();
  expect((await plan()).plan.changes).toMatchObject(retirement);
  await apply();
  await settled();
  expect(restarted.kept?.all()).toEqual([]);
  expect((await schedule())?.things).toEqual([]);
  expect((await plan()).plan.run).toEqual([]);
  expect(existsSync(join(restarted.home, '.mark'))).toBe(true);
  expect(existsSync(join(restarted.home, 'down-ran'))).toBe(false);
}, 15000);

test('a stalled drift check is stopped at the pass bound and a later check-in rechecks', async () => {
  const { agent, apply, plan, schedule, settled } = await fixture(`probe:
  check: |
    if test -f stall; then
      touch started
      sleep 60
    fi
    test -e installed
  apply: touch installed
  checkTimeoutSeconds: 120
`);
  await apply();
  await settled();
  writeFileSync(join(agent.home, 'stall'), '');
  agent.timers.fire('check-in');
  await until(() => existsSync(join(agent.home, 'started')), 'the check starts');
  agent.timers.fire('drift-bound');
  await agent.loop.idle();
  expect(agent.sent.at(-1)?.drift).toBeUndefined();
  expect((await plan()).plan.run).toMatchObject([{ operation: { id: 'scripts.step:probe' } }]);
  await until(
    () => !readdirSync(agent.home).some((name) => name.startsWith('.handspike-')),
    'the check finishes cleanup',
    2000,
  );
  unlinkSync(join(agent.home, 'stall'));
  unlinkSync(join(agent.home, 'installed'));
  await expect
    .poll(async () => (await schedule())?.things, { timeout: 2000 })
    .toMatchObject([{ outcome: 'drifted', thing: 'scripts.step:probe' }]);
}, 10000);

test('a corrected check can be applied after repeated drift timeouts', async () => {
  const { agent, apply, edit, plan, settled } = await fixture(`probe:
  check: |
    if test -f slow; then touch entered; sleep 60; fi
    test -e installed
  apply: touch installed
  checkTimeoutSeconds: 600
`);
  await apply();
  await settled();
  writeFileSync(join(agent.home, 'slow'), '');
  edit('probe: {check: "test -e installed", apply: "touch installed"}');
  const stall = async () => {
    const started = join(agent.home, 'entered');
    agent.timers.fire('check-in');
    await until(() => existsSync(started), 'the old check starts');
    agent.timers.fire('drift-bound');
    await agent.loop.idle();
    await until(
      () => !readdirSync(agent.home).some((name) => name.startsWith('.handspike-')),
      'check cleanup',
    );
    unlinkSync(started);
    expect((await plan()).plan.run).toMatchObject([{ operation: { id: 'scripts.step:probe' } }]);
  };
  await stall();
  await stall();
  expect(await apply()).toMatchObject([{ detail: 'already holds', status: 'completed' }]);
  await settled();
  expect((await plan()).plan.run).toEqual([]);
}, 15000);

test('a failed producer skips its consumer, and catch-up uses the edited checkout', async () => {
  const { agent, apply, behind, edit, hub, runs, schedule, settled } = await fixture(
    example.replace('test -f "$file" || exit 1', 'exit 3'),
  );
  expect(await apply()).toMatchObject([{ status: 'failed' }, { status: 'skipped' }]);
  await until(() => behind()?.reason === 'incomplete', 'the Hub records the failure');
  edit(example.replace('view:', 'copy:'));
  hub.advanceClock(450_000);
  await schedule();
  await settled();
  expect(runs()).toHaveLength(2);
  expect(readFileSync(join(agent.home, '.tool-view'), 'utf8')).toBe('2.1\n');
  expect(agent.kept?.all().map((row) => row.thing)).toEqual([
    'scripts.step:copy',
    'scripts.step:version',
  ]);
}, 15000);

test('edited Bash waits for an apply and a restart checks only the steps it actually reached', async () => {
  const { agent, apply, edit, plan, runs, schedule, settled, trip } = await fixture(
    example.replace('view:', 'copy:'),
  );
  await apply();
  await settled();
  const append = `new-step:
  check: touch checked
  apply: exit 3
`;
  edit(example.replace('view:', 'copy:') + append);
  await schedule();
  expect((await plan()).plan.changes.map((row) => row.item)).toEqual(['new-step']);
  await trip.stopAgent();
  writeFileSync(join(agent.home, '.tool-view'), 'changed');
  const restarted = await trip.restartAgent();
  expect(
    restarted.sent.some((report) =>
      report.drift?.things.some(
        (row) => row.thing === 'scripts.step:copy' && row.outcome === 'drifted',
      ),
    ),
  ).toBe(true);
  expect(existsSync(join(agent.home, 'checked'))).toBe(false);
  expect(runs()).toHaveLength(1);
}, 15000);

test('dynamic output values stay out of observed state, run details and stored checks even when logged', async () => {
  const { agent, apply, runs, schedule, settled } = await fixture(`source:
  outputs: [data]
  check: |
    cat input > "$HANDSPIKE_OUTPUTS/data" || exit 3
    cat input
  apply: exit 4
target:
  inputs: {TEXT: {step: source,output: data}}
  check: |
    echo "$TEXT" >&2
    test -f result || exit 1
    test "$TEXT" = "$(cat result)" || exit 2
  apply: |
    echo "$TEXT"
    printf '%s' "$TEXT" > result
`);
  const value = 'only-in-the-temporary-output';
  writeFileSync(join(agent.home, 'input'), value);
  await apply();
  await settled();
  expect(readFileSync(join(agent.home, 'result'), 'utf8')).toBe(value);
  writeFileSync(join(agent.home, 'result'), 'changed');
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'drifted', thing: 'scripts.step:target' },
  ]);
  expect(JSON.stringify([agent.sent, agent.kept?.all(), runs()])).not.toContain(value);
}, 15000);

test('a check error is unchecked and a failed replacement preserves the previous monitor', async () => {
  const { agent, apply, edit, schedule, settled } = await fixture(`old:
  check: test ! -f bad || exit 3
  apply: exit 4
`);
  await apply();
  await settled();
  const before = agent.kept?.all()[0]?.recorded;
  edit('old: {check: "exit 1", apply: "exit 4"}');
  expect(await apply()).toMatchObject([{ status: 'failed' }]);
  expect(agent.kept?.all()[0]?.recorded).toEqual(before);
  writeFileSync(join(agent.home, 'bad'), '');
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'unchecked', thing: 'scripts.step:old' },
  ]);
}, 15000);
