import { readdirSync, unlinkSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RunOptions, RunResult } from '@handspike/engine/executor/executor.js';
import type { ScriptedProgram } from '@handspike/engine/executor/scripted.js';
import { withSudo } from '@handspike/engine/executor/sudo.js';
import { permissionKey } from '@handspike/engine/inventory/permissions.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { hasOpenRootWork } from '@handspike/hub/src/apply/standing-sudo.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { inventoryRecorder } from '@handspike/hub/src/database/inventory.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { sshRoutes } from '@handspike/hub/src/database/ssh-routes.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import type { RunQueueOptions } from './queue.js';
import { node, now, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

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

const emptyInventory = {
  account: 'user',
  architecture: 'arm64',
  collectedAt: '2026-12-17T12:00:00.000Z',
  cores: 2,
  cpu: 'arm64',
  disks: [],
  facts: {},
  groups: ['staff'],
  issues: [],
  locations: [],
  memoryBytes: 2048,
  platform: 'Linux',
  release: '13',
  software: [],
};

async function fixture(
  scripts: string,
  authorize?: RunQueueOptions['authorize'],
  programs?: Record<string, ScriptedProgram>,
) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/variables.yaml': 'tool: {version: "2.1"}',
    'layers/tag-dev/scripts.yaml': scripts,
  });
  const scratch = makeScratchDirectory('agent-scripts');
  const trip = await startRoundTrip(scratch, {
    authorize,
    drift: true,
    fleet,
    ...(programs === undefined ? {} : { programs }),
  });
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
    const preview = await plan();
    const answer = await cli.apply(
      preview.digest,
      preview.plan.recovery || preview.plan.run.some(({ operation }) => operation.network)
        ? { approveNetwork: true }
        : {},
    );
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
    grant: (enabled: boolean) =>
      writeFileSync(
        join(fleet, 'fleet/hosts/node-a.yaml'),
        `name: node-a\nos: debian\ntags: [dev]\ngrants: [${enabled ? 'apply' : ''}]`,
      ),
    hub,
    plan,
    runs,
    schedule,
    scratch,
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

test('an absent consumer and its absent producer are removed consumer first, then found absent', async () => {
  const { agent, apply, edit, plan, settled } = await fixture(example);
  await apply();
  await settled();
  edit(`version:
  state: absent
  outputs: [location]
  check: |
    test "$HANDSPIKE_STATE" = absent || exit 3
    file="$HOME/.tool-version"
    test -f "$file" || exit 1
    printf '%s' "$file" > "$HANDSPIKE_OUTPUTS/location"
    exit 2
  down: |
    test -f "$HOME/.tool-view" && exit 4
    rm "$location" && echo version >> downs
view:
  state: absent
  inputs: {SOURCE: {step: version, output: location}}
  check: test -f "$HOME/.tool-view" || exit 1
  down: |
    test -f "$SOURCE" || exit 4
    rm "$HOME/.tool-view" && echo view >> downs
`);
  expect(
    (await plan()).plan.run.map(({ description, operation }) => [operation.id, description]),
  ).toEqual([
    ['scripts.outputs:version', 'read the outputs of version for the downs of its consumers'],
    ['scripts.step:view', expect.stringContaining('run down')],
    ['scripts.step:version', expect.stringContaining('run down')],
  ]);
  expect(await apply()).toMatchObject([
    { detail: 'read the outputs of version', status: 'completed' },
    { status: 'completed' },
    { status: 'completed' },
  ]);
  await settled();
  expect(readFileSync(join(agent.home, 'downs'), 'utf8')).toBe('view\nversion\n');
  expect(agent.kept?.all()).toEqual([]);
  expect(await apply()).toMatchObject([
    { detail: 'version is already absent', status: 'completed' },
    { detail: 'already holds: its producer version is absent', status: 'completed' },
    { detail: 'already holds', status: 'completed' },
  ]);
  await settled();
  expect(readFileSync(join(agent.home, 'downs'), 'utf8')).toBe('view\nversion\n');
}, 15000);

test('an Agent upgraded past the scripts.step version that kept its checks checks each step again once', async () => {
  const { agent, apply, edit, plan, schedule, settled } = await fixture(example);
  await apply();
  await settled();
  // The rows an Agent that held scripts.step version 1 kept.
  for (const row of agent.kept?.all() ?? []) {
    const { formula, recorded, thing } = row;
    agent.kept?.apply(thing, { formula, formulaVersion: 1, kind: 'record', recorded }, row.keptAt);
  }
  edit(example.slice(0, example.indexOf('view:')));
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'unchecked', reason: 'formula-version-lost', thing: 'scripts.step:version' },
    { outcome: 'unchecked', reason: 'formula-version-lost', thing: 'scripts.step:view' },
  ]);
  expect((await plan()).plan.run.map(({ description }) => description).toSorted()).toEqual([
    expect.stringContaining('check version'),
    'stop monitoring view',
  ]);
  expect(await apply()).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  await settled();
  expect(agent.kept?.all()).toMatchObject([{ formulaVersion: 2, thing: 'scripts.step:version' }]);
  // The Hub plans from the drift the Agent last reported, until its next check-in.
  expect((await schedule())?.things).toEqual([]);
  expect((await plan()).plan.run).toEqual([]);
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

test('a cooperating check cannot mask discovery and check-in only catches up independent work', async () => {
  const recipe = `setup:
  check: '"$SUDO_ASKPASS" || :; echo tried >> attempts; exit 0'
  apply: 'exit 4'
  outputs: [LOCATION]
consumer:
  inputs: {SOURCE: {step: setup, output: LOCATION}}
  check: 'exit 1'
  apply: 'exit 4'
plain:
  check: 'test -e independent'
  apply: 'touch independent'
`;
  const { agent, apply, behind, edit, hub, plan, runs, schedule, trip } = await fixture(recipe);
  expect(await apply()).toMatchObject([
    { reason: 'needs-sudo', status: 'failed' },
    { status: 'skipped' },
    { status: 'completed' },
  ]);
  await until(() => behind()?.needsSudo === true, 'the Hub marks the Node behind for sudo');
  expect((await plan()).plan).toMatchObject({
    held: [{ id: 'scripts.step:setup', needsSudo: 'discovered' }, { id: 'scripts.step:consumer' }],
    next: 'handspike apply --sudo-stdin --yes',
    run: [],
  });
  await trip.stopAgent();
  await trip.restartAgent();
  edit(`${recipe}extra: {check: 'test -e extra', apply: 'touch extra'}\n`);
  hub.advanceClock(900000);
  await schedule();
  await until(
    () => runs().length === 2 && runs()[1]?.endedAt !== undefined,
    'the report finishes independent work',
  );
  expect(runs()[1]?.operations.map((row) => row.id)).toEqual(['scripts.step:extra']);
  expect(readFileSync(join(agent.home, 'attempts'), 'utf8')).toBe('tried\n');
  expect(behind()?.needsSudo).toBe(true);
}, 15000);

test('refusal, attended failure and successful repair through the two HTTP calls', async () => {
  let count = 0;
  const { agent, apply, cli, edit, hub, plan, runs, settled } = await fixture(
    `tool:
  check: 'test -f marker || { "$SUDO_ASKPASS" || :; exit 1; }'
  apply: 'exit 4'
`,
    async (base, password, signal) => {
      count += 1;
      if (password !== 'checked-example') {
        return { reason: 'sudo-password-refused' };
      }
      return { executor: withSudo(base, password, signal) };
    },
  );
  expect(await apply()).toMatchObject([{ reason: 'needs-sudo' }]);
  const authorized = async (sudoPassword: string) => {
    const answer = await cli.plan({ sudo: true });
    if (answer.outcome !== 'planned') {
      throw new Error('no plan');
    }
    const result = await cli.apply(answer.digest, { sudoPassword });
    if (result.outcome !== 'pushed') {
      throw new Error(result.outcome);
    }
    await until(() => hub.record(result.run).endedAt !== undefined, 'the authorized run ends');
    await agent.queue.idle();
    await agent.loop.idle();
    return hub.record(result.run).operations;
  };
  edit(`tool:
  check: 'test -f marker'
  apply: 'exit 4'
independent:
  check: 'test -f after'
  apply: 'touch after'
`);
  expect(await authorized('wrong-example')).toMatchObject([
    { reason: 'sudo-password-refused', status: 'skipped' },
    { status: 'skipped' },
  ]);
  expect((await cli.state()).runs[0]?.reason).toBe('sudo-password-refused');
  expect(await authorized('checked-example')).toMatchObject([
    { attended: true, status: 'failed' },
    { status: 'skipped' },
  ]);
  expect(existsSync(join(agent.home, 'after'))).toBe(false);
  expect((await plan()).plan.held).toHaveLength(1);
  writeFileSync(join(agent.home, 'marker'), '');
  expect(await authorized('checked-example')).toMatchObject([
    { status: 'completed' },
    { status: 'completed' },
  ]);
  await settled();
  expect((await plan()).plan.held).toEqual([]);
  expect(count).toBe(3);
  expect(JSON.stringify([agent.sent, agent.kept?.all(), runs()])).not.toMatch(
    /wrong-example|checked-example/u,
  );
}, 15000);

test.each(['declared', 'discovered'])(
  'a %s sudo hold does not renew settled inputs or absence on each report',
  async (kind) => {
    const { apply, behind, hub, runs, schedule, plan, cli } = await fixture(`producer:
  outputs: [LOC]
  check: 'echo here > "$HANDSPIKE_OUTPUTS/LOC"'
  apply: 'exit 4'
consumer:
  inputs: {LOC: {step: producer, output: LOC}}
  elevation: ${kind === 'declared' ? 'root' : 'user'}
  check: '"$SUDO_ASKPASS" || :; exit 1'
  apply: 'exit 4'
gone:
  state: absent
  check: 'test -e gone'
  down: 'exit 4'
`);
    await apply();
    await until(() => behind()?.needsSudo === true, 'only sudo work remains');
    expect((await plan()).plan.run.map(({ operation }) => operation.id)).toEqual([
      'scripts.step:gone',
    ]);
    for (let pass = 0; pass < 3; pass++) {
      hub.advanceClock(900000);
      const before = behind()?.recordedAt;
      // oxlint-disable-next-line eslint/no-await-in-loop -- finish each report before the next.
      await schedule();
      // oxlint-disable-next-line eslint/no-await-in-loop -- wait until the finisher has handled this report.
      await until(() => behind()?.recordedAt !== before, 'finisher records the hold');
      expect(runs()).toHaveLength(1);
    }
    const authorized = await cli.plan({ sudo: true });
    if (authorized.outcome !== 'planned') {
      throw new Error('expected a plan');
    }
    expect(authorized.plan.run.map(({ operation }) => operation.id)).toEqual(
      expect.arrayContaining([
        'scripts.step:producer',
        'scripts.step:consumer',
        'scripts.step:gone',
      ]),
    );
  },
);

// The one-run sudo password between the real CLI client, Hub, and Agent: it reaches the
// Agent's validation, and nothing the Hub or the Agent keeps: the Hub's database, the database's
// log, a `VACUUM INTO` copy of it, the Agent's state folder, its home and the run's backups, the
// reports, the stored checks and drift, and the answers of plan, apply, the run read, and state.
// Each value is a phrase of plain words, which no redaction by shape removes.

/**
 * The files under `scratch` that hold `value`, having read both databases, and the logs of those
 * open: a database the Agent closed has folded its log back in.
 */
function filesHolding(
  scratch: string,
  database: Parameters<typeof backUpDatabase>[0],
  value: string,
) {
  backUpDatabase(database, join(scratch, `hub-backup-${String(Date.now())}.db`));
  const scan = scanFolder(scratch, value);
  expect(scan.scanned).toEqual(
    expect.arrayContaining(['hub.db', 'hub.db-wal', 'agent/log/agent.db', 'agent/kept/kept.db']),
  );
  expect(scan.scanned.some((name) => name.startsWith('hub-backup-'))).toBe(true);
  return scan.holding;
}

test('an authorized apply refused, then accepted, keeps both passwords out of every file, backup, and answer', async () => {
  const refused = 'cobalt orchard sings twice';
  const accepted = 'juniper lattice folds slowly';
  const received: string[] = [];
  const { agent, cli, hub, runs, scratch } = await fixture(
    `tool:
  check: 'test -f "$HOME/marker" || { "$SUDO_ASKPASS" || :; exit 1; }'
  apply: 'touch "$HOME/marker"'
`,
    async (base, password, signal) => {
      received.push(password);
      return password === accepted
        ? { executor: withSudo(base, password, signal) }
        : { reason: 'sudo-password-refused' };
    },
  );
  const answers: unknown[] = [];
  const authorized = async (sudoPassword: string) => {
    const planned = await cli.plan({ sudo: true });
    if (planned.outcome !== 'planned') {
      throw new Error('no plan');
    }
    const result = await cli.apply(planned.digest, { sudoPassword });
    answers.push(planned, result);
    if (result.outcome !== 'pushed') {
      throw new Error(result.outcome);
    }
    await until(() => hub.record(result.run).endedAt !== undefined, 'the authorized run ends');
    await agent.queue.idle();
    await agent.loop.idle();
    answers.push(await cli.run(result.run));
    return hub.record(result.run).operations;
  };
  expect(await authorized(refused)).toMatchObject([
    { reason: 'sudo-password-refused', status: 'skipped' },
  ]);
  expect(await authorized(accepted)).toMatchObject([{ status: 'completed' }]);
  expect(received).toEqual([refused, accepted]);
  expect(existsSync(join(agent.home, 'marker'))).toBe(true);
  answers.push(await cli.state());
  for (const password of [refused, accepted]) {
    expect(
      textsHolding([JSON.stringify([answers, agent.sent, agent.kept?.all(), runs()])], password),
    ).toEqual([]);
    expect(filesHolding(scratch, hub.database, password)).toEqual([]);
  }
}, 15000);

test('an Agent stopped while it validates the password, which starts again and replays its log, leaves it nowhere and is never handed it again', async () => {
  const password = 'russet harbor counts sheep';
  const received: string[] = [];
  const validating = Promise.withResolvers<void>();
  const { cli, hub, runs, scratch, trip } = await fixture(
    `tool:
  check: 'test -f "$HOME/marker" || { "$SUDO_ASKPASS" || :; exit 1; }'
  apply: 'touch "$HOME/marker"'
`,
    async (_base, given, signal) => {
      received.push(given);
      validating.resolve();
      const aborted = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      await aborted.promise;
      return { reason: 'sudo-validation-failed' };
    },
  );
  const planned = await cli.plan({ sudo: true });
  if (planned.outcome !== 'planned') {
    throw new Error('no plan');
  }
  const pushed = await cli.apply(planned.digest, { sudoPassword: password });
  if (pushed.outcome !== 'pushed') {
    throw new Error(pushed.outcome);
  }
  await validating.promise;
  await trip.stopAgent();
  expect(filesHolding(scratch, hub.database, password)).toEqual([]);

  // The Agent starts again, ends the run it held, and reports its log; the Hub's finisher then
  // handles the Node's work again, which needs sudo, so nothing is pushed with a password.
  const restarted = await trip.restartAgent();
  await until(() => hub.record(pushed.run).endedAt !== undefined, 'the Hub hears the run end');
  await restarted.queue.idle();
  await restarted.loop.idle();
  expect(received).toEqual([password]);
  const answers = [planned, pushed, await cli.run(pushed.run), await cli.state()];
  expect(
    textsHolding(
      [JSON.stringify([answers, restarted.sent, restarted.kept?.all(), runs()])],
      password,
    ),
  ).toEqual([]);
  expect(filesHolding(scratch, hub.database, password)).toEqual([]);
}, 15000);

test('a missing standing permission holds the consumer without rerunning a settled producer', async () => {
  const producer = `producer:
  outputs: [LOC]
  check: 'echo here > "$HANDSPIKE_OUTPUTS/LOC"'
  apply: 'exit 4'
`;
  const { apply, settled, edit, plan } = await fixture(producer);
  await apply();
  await settled();
  edit(`${producer}
consumer:
  inputs: {LOC: {step: producer, output: LOC}}
  passwordlessSudo: [{command: /usr/bin/example, args: [refresh]}]
  check: 'exit 1'
  apply: 'exit 4'
`);
  const waiting = await plan();
  expect(waiting.plan.held).toMatchObject([
    { id: 'scripts.step:consumer', reason: { sudoPermission: 'missing' } },
  ]);
  expect(waiting.plan.run).toEqual([]);
}, 15000);

test('revocation after approval fails the declared operation, skips its consumer and reports no arguments', async () => {
  const scratch = makeScratchDirectory('permission-trip');
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]',
    'layers/base/scripts.yaml': `
refresh:
  passwordlessSudo: [{command: /usr/bin/example, args: ["private argument"]}]
  outputs: [location]
  check: 'exit 1'
  apply: 'exit 4'
view:
  inputs: {SOURCE: {step: refresh, output: location}}
  check: 'exit 1'
  apply: 'exit 4'
other:
  check: 'true'
  apply: 'exit 4'
`,
  });
  let probes = 0;
  const trip = await startRoundTrip(scratch, {
    drift: true,
    fleet,
    programs: {
      '/bin/bash': () => ({ code: 0, stderr: '', stdout: '' }),
      '/usr/bin/sudo': (args) => {
        if (args.includes('-V')) {
          return { code: 0, stderr: '', stdout: 'Sudo version 1.9.16p2\n' };
        }
        probes++;
        return { code: 1, stderr: '', stdout: '' };
      },
    },
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const { agent, hub } = trip;
  const credential = nodeCredentials(hub.database).pairingHashes(node)!.agentCredentialSha256;
  const key = permissionKey({ args: ['private argument'], command: '/usr/bin/example' });
  const collectedAt = '2026-12-17T12:00:00.000Z';
  inventoryRecorder(hub.database, () => collectedAt)(credential, {
    inventory: {
      account: 'user',
      architecture: 'arm64',
      collectedAt,
      cores: 2,
      cpu: 'arm64',
      disks: [],
      facts: {},
      groups: ['staff'],
      issues: [],
      locations: [],
      memoryBytes: 2048,
      passwordlessSudo: { [key]: 'allowed' },
      platform: 'Linux',
      release: '13',
      software: [],
    },
    sequence: 1,
  });
  const cli = hub.cli();
  const planned = await cli.plan();
  if (planned.outcome !== 'planned') {
    throw new Error('no plan');
  }
  expect(planned.plan.held).toEqual([]);
  expect(probes).toBe(0);
  const pushed = await cli.apply(planned.digest);
  if (pushed.outcome !== 'pushed') {
    throw new Error(pushed.outcome);
  }
  await until(() => hub.record(pushed.run).endedAt !== undefined, 'permission run ended');
  const record = await cli.run(pushed.run);
  expect(record.operations).toMatchObject([
    {
      detail: expect.stringMatching(/passwordless sudo.*denied.*Check.*policy/u),
      id: 'scripts.step:refresh',
      status: 'failed',
    },
    { id: 'scripts.step:view', status: 'skipped' },
    { id: 'scripts.step:other', status: 'completed' },
  ]);
  expect(probes).toBe(1);
  expect(JSON.stringify([agent.sent, agent.kept?.all(), record, planned, pushed])).not.toContain(
    'private argument',
  );
}, 15000);

// Runs Bash for real in the scratch home.
const bash = (args: readonly string[], options?: RunOptions): RunResult => {
  const ran = Bun.spawnSync(['/bin/bash', ...args], {
    cwd: options?.cwd ?? '/',
    env: { HOME: options?.cwd ?? '/', PATH: '/usr/bin:/bin', ...options?.env },
    stdin: Buffer.from(options?.input ?? ''),
  });
  return { code: ran.exitCode, stderr: '', stdout: ran.stdout.toString() };
};

const everything =
  '\nSudoers entry:\n    RunAsUsers: ALL\n    Options: !authenticate\n    Commands:\n\tALL\n';

// Bash and sudo on a Node whose rules allow everything without a password while `allowed` answers
// true. What sudo runs as root runs here as this account.
const passwordlessPrograms = (allowed: () => boolean): Record<string, ScriptedProgram> => ({
  '/bin/bash': bash,
  '/usr/bin/sudo': (args, options) => {
    if (!args.includes('-ll')) {
      return bash(args.slice(6), options);
    }
    return allowed()
      ? {
          code: 0,
          stderr: '',
          stdout: everything,
        }
      : { code: 1, stderr: 'sudo: a password is required\n', stdout: '' };
  },
});

const rootStep = (name: string) =>
  `${name}: {elevation: root, check: 'test -e ${name}', apply: 'touch ${name}'}\n`;

test('a Node with full passwordless sudo catches up on root work, reports its drift, and holds it once the rule goes', async () => {
  let allowed = true;
  const { agent, apply, behind, edit, hub, plan, runs, schedule, trip } = await fixture(
    rootStep('one'),
    undefined,
    passwordlessPrograms(() => allowed),
  );
  const credential = nodeCredentials(hub.database).pairingHashes(node)!.agentCredentialSha256;
  const publish = inventoryRecorder(hub.database, now);
  let sequence = 0;
  // The Agent's inspection publishes this at each check-in.
  const inspect = () => {
    sequence += 1;
    publish(credential, {
      inventory: {
        ...emptyInventory,
        fullPasswordlessSudo: allowed ? 'allowed' : 'password-required',
      },
      sequence,
    });
  };
  expect((await plan()).plan.held).toMatchObject([{ needsSudo: 'declared' }]);
  inspect();
  expect(await apply()).toMatchObject([{ status: 'completed' }]);
  await until(() => behind() === undefined, 'the apply clears the Node');

  // Root work edited in while the Node is away reaches it in catch-up, with no password.
  edit(rootStep('one') + rootStep('two'));
  await trip.stopAgent();
  const answer = await hub.cli().apply((await plan()).digest);
  expect(answer.outcome).toBe('not-pushed');
  await trip.restartAgent();
  hub.advanceClock(900000);
  await schedule();
  await until(() => existsSync(join(agent.home, 'two')), 'catch-up runs the root step');
  await until(() => behind() === undefined, 'catch-up clears the Node');
  await trip.agent.queue.idle();

  // The root check runs at a check-in, so removing what the step made is drift.
  unlinkSync(join(agent.home, 'two'));
  expect((await schedule())?.things).toMatchObject([
    { outcome: 'drifted', thing: 'scripts.step:two' },
  ]);

  // The rule goes after the plan. The operation fails before its Bash, and later plans hold it.
  const before = runs().length;
  allowed = false;
  expect(await apply()).toMatchObject([{ reason: 'needs-sudo', status: 'failed' }]);
  expect(existsSync(join(agent.home, 'two'))).toBe(false);
  inspect();
  expect((await plan()).plan).toMatchObject({ held: [{ id: 'scripts.step:two' }], run: [] });

  // Once the rule is back, catch-up still leaves the work to an operator's apply.
  allowed = true;
  inspect();
  hub.advanceClock(900000);
  await schedule();
  expect(runs()).toHaveLength(before + 1);
  expect(await apply()).toMatchObject([{ status: 'completed' }]);
  expect(existsSync(join(agent.home, 'two'))).toBe(true);
  expect(hasOpenRootWork(hub.database, node)).toBe(false);
}, 30000);

test('a root step runs as root on a Node whose sudo runs commands as another account by default', async () => {
  const { agent, apply, hub } = await fixture(
    `probe: {elevation: root, check: 'test -e account', apply: 'echo "$TEST_EFFECTIVE_ACCOUNT" > account'}\n`,
    undefined,
    {
      '/bin/bash': bash,
      // Its rules set `Defaults runas_default=builder`, which decides when a call names no account.
      '/usr/bin/sudo': (args, options) => {
        if (args.includes('-ll')) {
          return { code: 0, stderr: '', stdout: everything };
        }
        const program = args.indexOf('/bin/bash');
        const named = args.slice(0, program).indexOf('-u');
        return bash(args.slice(program + 1), {
          ...options,
          env: { TEST_EFFECTIVE_ACCOUNT: named === -1 ? 'builder' : (args[named + 1] ?? '') },
        });
      },
    },
  );
  const credential = nodeCredentials(hub.database).pairingHashes(node)!.agentCredentialSha256;
  inventoryRecorder(hub.database, now)(credential, {
    inventory: { ...emptyInventory, fullPasswordlessSudo: 'allowed' },
    sequence: 1,
  });
  expect(await apply()).toMatchObject([{ status: 'completed' }]);
  expect(readFileSync(join(agent.home, 'account'), 'utf8')).toBe('root\n');
}, 15000);

const networkRecipe = `
route:
  changesNetwork: true
  check: 'test -f "$HOME/route"'
  apply: 'touch "$HOME/route"'
later:
  check: 'test -f "$HOME/later"'
  apply: 'touch "$HOME/later"'
`;

test('a network barrier waits for a call on a new authenticated connection before independent work', async () => {
  const { agent, hub, trip, apply } = await fixture(networkRecipe);
  const old = hub.links.connectionFor(node);
  const calls: string[] = [];
  trip.onCall = async (call, serve) => {
    if (call.name === 'network') {
      expect(existsSync(join(agent.home, 'later'))).toBe(false);
      expect(hub.links.connectionFor(node)).not.toBe(old);
      calls.push((call.body as { action: string }).action);
    }
    return serve(call);
  };
  expect((await apply()).map((op) => op.status)).toEqual(['completed', 'completed']);
  expect(calls).toEqual(['check', 'continue']);
  expect(agent.queue.networkHeld()).toBe(false);
}, 15000);

test('a failed call holds after a revert and restart until new checks and approval of the new state', async () => {
  const { agent, hub, trip, apply, plan, cli, edit, runs } = await fixture(networkRecipe);
  const old = await plan();
  trip.onCall = async (call, serve) =>
    call.name === 'network' && (call.body as { action: string }).action === 'check'
      ? { body: { ...(call.body as object), node: 'another-node' }, status: 200 }
      : serve(call);
  expect((await apply()).map((op) => op.status)).toEqual(['failed', 'skipped']);
  expect(existsSync(join(agent.home, 'later'))).toBe(false);
  unlinkSync(join(agent.home, 'route'));
  await trip.stopAgent();
  trip.onCall = undefined;
  await trip.restartAgent();
  hub.advanceClock(3600000);
  await trip.agent.loop.checkInLogged();
  await trip.agent.loop.idle();
  expect(trip.agent.queue.networkHeld()).toBe(true);
  const unchecked = await plan();
  expect((await cli.apply(unchecked.digest)).outcome).toBe('not-pushed');
  expect((await hub.recovery.verify(node)).outcome).toBe('verified');
  const checked = await plan();
  expect(checked.plan.recovery?.proof).toBeDefined();
  expect(checked.plan.run.map((item) => item.operation.id)).toContain('scripts.step:route');
  expect((await cli.apply(old.digest)).outcome).toBe('plan-changed');
  expect((await cli.apply(unchecked.digest)).outcome).toBe('plan-changed');
  expect(trip.agent.queue.networkHeld()).toBe(true);
  expect(runs()).toHaveLength(1);
  edit(networkRecipe.slice(networkRecipe.indexOf('later:')));
  expect((await cli.apply(checked.digest)).outcome).toBe('plan-changed');
  expect((await apply()).every((op) => op.status === 'completed')).toBe(true);
  expect(existsSync(join(agent.home, 'route'))).toBe(false);
  expect(existsSync(join(agent.home, 'later'))).toBe(true);
  expect(trip.agent.queue.networkHeld()).toBe(false);
}, 20000);

test('SSH failure alone holds a working Agent, and a verified empty plan still requires fresh approval', async () => {
  const { agent, hub, trip, apply, plan, cli, edit, runs, grant } = await fixture(networkRecipe);
  let repaired = false;
  const checks: string[] = [];
  hub.checkSsh = async (name) => {
    checks.push(name);
    if (!repaired) {
      throw new Error('SSH unavailable');
    }
  };
  sshRoutes(hub.database).record(
    node,
    { account: 'user', address: 'node.example.com', port: 22 },
    hub.now(),
  );
  sshRoutes(hub.database).recordManagedAccount(node, 'user');
  const result = await apply();
  expect(result[0]?.detail).toContain('fresh SSH login');
  expect(hub.links.openForCalls(node)).toBe(true);
  expect(agent.queue.networkHeld()).toBe(true);
  expect((await hub.recovery.verify(node)).outcome).toBe('held');
  expect(existsSync(join(agent.home, 'later'))).toBe(false);
  edit('{}');
  repaired = true;
  expect((await hub.recovery.verify(node)).outcome).toBe('verified');
  expect(checks).toEqual([node, node, node]);
  const first = await plan();
  expect(first.plan.run).toHaveLength(0);
  expect((await cli.apply(first.digest)).outcome).toBe('not-pushed');
  await trip.stopAgent();
  await trip.restartAgent();
  expect((await cli.apply(first.digest, { approveNetwork: true })).outcome).toBe('plan-changed');
  expect((await cli.state()).behind?.detail).toContain('verify-network');
  expect(trip.agent.queue.networkHeld()).toBe(true);
  expect((await hub.recovery.verify(node)).outcome).toBe('verified');
  const second = await plan();
  expect(second.digest).not.toBe(first.digest);
  grant(false);
  await expect(cli.apply(second.digest, { approveNetwork: true })).rejects.toMatchObject({
    problem: { kind: 'not-granted' },
  });
  expect(trip.agent.queue.networkHeld()).toBe(true);
  grant(true);
  expect((await cli.apply(second.digest, { approveNetwork: true })).outcome).toBe('nothing-to-do');
  expect(trip.agent.queue.networkHeld()).toBe(false);
  expect(runs()).toHaveLength(1);
}, 30000);
