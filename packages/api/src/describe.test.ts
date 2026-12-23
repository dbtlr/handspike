import { expect, test } from 'vite-plus/test';

import {
  describeApplyRefusal,
  describeHoldReason,
  describeNotPushed,
  describeOperationChange,
  describePlan,
  describeRunEnding,
} from './describe.js';
import { newLogIdentity, newRunIdentity, nodeIdentitySchema } from './identity.js';
import type { ApplyRefusal, BehindRecord, RecordedOperation, RunRecord } from './requests.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const hubVersion = '0.4.0';
const run = newRunIdentity();
const at = '2026-12-07T12:00:00.000Z';
const behind: BehindRecord = {
  detail: 'Another push is under way.',
  node: nodeA,
  reason: 'unreached',
  recordedAt: at,
  since: at,
};

test('every apply refusal has a sentence naming the Node', () => {
  const refusals: ApplyRefusal[] = [
    { kind: 'not-paired' },
    { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
    { kind: 'unanswered-run', run },
    { detail: 'too big', kind: 'malformed' },
    { kind: 'push-under-way' },
    { carriedBy: 'agent', kind: 'run-in-progress', run },
    { carriedBy: 'hub', kind: 'run-in-progress', run },
    { kind: 'state-moved' },
    { kind: 'agent-refused', refusal: 'too_many_runs', run },
    { kind: 'no-answer', outcome: 'unanswered', run },
    { kind: 'no-answer', outcome: 'withdrawn', run },
  ];
  for (const refusal of refusals) {
    expect(describeApplyRefusal(refusal, nodeA, true, hubVersion)).toContain('node-a');
    // An apply that only starts drift checks leaves the Node as it was, and nothing sends it later.
    const alone = describeNotPushed(refusal, nodeA, null, hubVersion);
    expect(alone).not.toMatch(/ is behind|follows once/u);
  }
  expect(describeNotPushed({ kind: 'no-answer', outcome: 'withdrawn', run }, nodeA, null)).toBe(
    `The push of run ${run} to node-a got no answer and was withdrawn; none of it ran. node-a is not behind, so nothing follows by itself. Plan and apply again.`,
  );
  expect(
    describeApplyRefusal(
      { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
      nodeA,
      true,
      hubVersion,
    ),
  ).toContain('0.3.0');
  expect(
    describeApplyRefusal(
      { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
      nodeA,
      true,
      hubVersion,
    ),
  ).toContain(hubVersion);
  const underWay = `The Hub is bringing it to ${hubVersion}: step 1, the update call, is under way.`;
  expect(
    describeApplyRefusal(
      { agentVersion: hubVersion, kind: 'not-at-hub-version', update: underWay },
      nodeA,
      true,
      hubVersion,
    ),
  ).toBe(
    `The Agent of node-a reports ${hubVersion}; the Hub pushes it no run until it has brought it to its version. ${underWay} node-a is behind.`,
  );
  expect(
    describeApplyRefusal(
      { carriedBy: 'hub', kind: 'run-in-progress', run },
      nodeA,
      true,
      hubVersion,
    ),
  ).toContain('node adopt');
  expect(describeApplyRefusal({ kind: 'state-moved' }, nodeA, true, hubVersion)).toContain(
    'apply again',
  );
});

test('an apply that pushed nothing adds the behind record only when the reason does not say it', () => {
  expect(describeNotPushed({ kind: 'push-under-way' }, nodeA, behind)).toContain(
    '\nnode-a is behind (unreached)',
  );
  expect(describeNotPushed({ kind: 'push-under-way' }, nodeA, null)).not.toContain('\n');
  expect(
    describeNotPushed({ kind: 'no-answer', outcome: 'withdrawn', run }, nodeA, behind),
  ).not.toContain('\n');
});

test('a plan whose only changes have no operation reads as nothing to do, and lists them apart', () => {
  const unmanaged = {
    action: 'unmanaged',
    detail: 'not declared',
    item: '~/.profile',
    provider: 'shell',
  };
  const lines = describePlan({
    basis: { log: newLogIdentity(), sequence: 1 },
    cannotApply: [unmanaged],
    changes: [unmanaged],
    held: [],
    node: nodeA,
    plannedAt: at,
    run: [],
  });
  expect(lines[0]).toBe('node-a matches its configuration; there is nothing to do.');
  expect(lines).toContain('Reported, not applied (1):');
  expect(lines.join('\n')).not.toContain('change(s)');
});

const change = (action: string, item: string) => ({
  action,
  detail: 'd',
  item,
  provider: 'files',
});

test('a plan tells the drift checks it starts apart from the changes it makes', () => {
  const first = (changes: ReturnType<typeof change>[]) =>
    describePlan({
      basis: { log: newLogIdentity(), sequence: 1 },
      cannotApply: [],
      changes,
      held: [],
      node: nodeA,
      plannedAt: at,
      run: [],
    })[0];
  expect(first([change('monitor', '~/.profile'), change('monitor', '~/.vimrc')])).toBe(
    'node-a matches its configuration. An apply only starts checking 2 item(s) for drift, and changes none of them.',
  );
  expect(first([change('monitor', '~/.profile'), change('install', '~/.vimrc')])).toBe(
    'node-a: 1 change(s) to apply. It also starts checking 1 item(s) for drift.',
  );
});

const op = (
  status: RecordedOperation['status'],
  more: Partial<RecordedOperation> = {},
): RecordedOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 2,
  id: 'files.file:~/.zshrc',
  neverRan: false,
  outcomeUnknown: false,
  requires: [],
  status,
  statusAt: at,
  ...more,
});

test('an operation change reads with the description the plan gave it', () => {
  const descriptions = new Map([['files.file:~/.zshrc', 'write ~/.zshrc']]);
  expect(describeOperationChange(op('working'), descriptions)).toBe('→ working write ~/.zshrc');
  expect(describeOperationChange(op('failed', { detail: 'it broke' }), descriptions)).toBe(
    '✗ failed write ~/.zshrc: it broke',
  );
  expect(describeOperationChange(op('completed'), new Map())).toBe(
    '✓ completed files.file:~/.zshrc',
  );
});

const ended = (operations: RecordedOperation[], more: Partial<RunRecord> = {}): RunRecord => ({
  endedAt: at,
  log: newLogIdentity(),
  node: nodeA,
  operations,
  outcome: 'accepted',
  recordedAt: at,
  run,
  ...more,
});

test('a run that completed ends without a failure, unless the plan held operations back', () => {
  expect(describeRunEnding(ended([op('completed')]), nodeA, behind, 0)).toEqual({
    lines: [`Run ${run} ended: 1 completed, 0 failed, 0 skipped.`],
  });
  expect(describeRunEnding(ended([op('completed')]), nodeA, behind, 2).failure).toEqual({
    kind: 'held',
    message: 'node-a is behind: 2 operation(s) were held back and not sent.',
  });
});

test('a run with a failed or skipped operation, or a lost run, has not completed', () => {
  const failed = describeRunEnding(ended([op('failed')]), nodeA, behind, 0);
  expect(failed.failure?.kind).toBe('not-completed');
  expect(failed.lines.at(-1)).toContain('node-a is behind');
  const lost = describeRunEnding(
    ended([op('failed', { detail: 'the Node left the log' })], { outcome: 'lost' }),
    nodeA,
    behind,
    0,
  );
  expect(lost.failure).toEqual({
    kind: 'not-completed',
    message: `Run ${run} was lost; node-a is behind. the Node left the log`,
  });
});

test('a run that left its Node not behind asks for another plan and apply when it does not complete', () => {
  const next = 'node-a is not behind, so nothing follows by itself. Plan and apply again.';
  expect(describeRunEnding(ended([op('failed')]), nodeA, null, 0).lines.at(-1)).toBe(next);
  const lost = describeRunEnding(ended([op('skipped')], { outcome: 'lost' }), nodeA, null, 0);
  expect(lost.failure?.message).toBe(`Run ${run} was lost; ${next}`);
});

test('a run with an unknown outcome says that the Hub sends no more by itself, never that it is pushed again', () => {
  const script = { formula: 'scripts.step', id: 'scripts.step:setup', outcomeUnknown: true };
  const { lines } = describeRunEnding(ended([op('failed', script)]), nodeA, behind, 0);
  expect(lines.at(-1)).toBe(
    'The outcome of scripts.step:setup is unknown, so the Hub sends no more by itself. Check node-a, then apply again.',
  );
});

test('a file that was cut off is pushed again, since nothing of it still runs', () => {
  const { lines } = describeRunEnding(
    ended([op('failed', { outcomeUnknown: true })]),
    nodeA,
    behind,
    0,
  );
  expect(lines.at(-1)).toContain('pushes these again at a later report');
});

const held = (operation: string) => describeHoldReason({ kind: 'requires-held', operation });

test('each package hold tells the operator the next step', () => {
  expect(held('packages:brew:write-access')).toBe(
    'Homebrew is not writable. Ask the operator to grant write access or change ownership.',
  );
  expect(held('packages:mise:write-access')).toBe(
    "mise's folders are not writable. Ask the operator to grant the managed account write access to ~/.local/share/mise, ~/.local/state/mise, ~/.config/mise and ~/.config/mise/conf.d.",
  );
  expect(held('packages:mise:override:~/.config/mise/config.toml')).toBe(
    '~/.config/mise/config.toml asks for this tool, so Handspike leaves it alone. Remove the tool from ~/.config/mise/config.toml, then plan again.',
  );
  expect(held('packages:mise:elsewhere:/home/user/bin/mise')).toBe(
    'mise is installed at /home/user/bin/mise, outside the folders Handspike uses, and Handspike never installs a second copy. Move it to ~/.local/bin, or replace the setup step under setup.mise in packages.yaml, then plan again.',
  );
  expect(held('an Agent that reports mise')).toBe(
    'the Agent does not report mise yet. Plan again once the Agent runs a version that manages mise.',
  );
  expect(held('a current inventory')).toBe(
    "the Hub has no current inventory of the Node. Plan again after the Agent's next inspection.",
  );
});

test('each apt hold tells the operator the next step', () => {
  expect(held('packages:apt:not-present')).toBe(
    'apt is not present on this Node. Handspike uses apt-get, apt-mark, apt-cache and dpkg-query from /usr/bin and never installs apt. Remove the apt items from the scopes this Node selects.',
  );
  expect(held('packages:apt:interrupted')).toBe(
    'dpkg reports that an earlier run was interrupted, so Handspike holds every apt change. Run sudo dpkg --configure -a on the Node, then plan again.',
  );
  expect(held('packages:apt:hold:openssl')).toBe(
    'openssl is held by apt-mark hold, and Handspike never changes a hold. Run sudo apt-mark unhold openssl to release it, then plan again.',
  );
  expect(held('packages:apt:removes:wget,git')).toBe(
    'removing this package would also remove wget, git, which depend on it. Declare those absent too, or withdraw the absence, then plan again.',
  );
  expect(held('packages:apt:removal-refused')).toBe(
    'apt refuses to remove this package on its own, as for one the system needs. Withdraw the absence, or remove the package by hand, then plan again.',
  );
  expect(held('an Agent that reports apt')).toBe(
    'the Agent does not report apt yet. Plan again once the Agent runs a version that manages apt.',
  );
});

test('a package policy hold says what blocked the update directly', () => {
  expect(held('packages:update:apt candidate 19 is outside >=18 <19')).toBe(
    'apt candidate 19 is outside >=18 <19.',
  );
});

test('a failed attended operation needs another operator apply', () => {
  const failure = op('failed', {
    attended: true,
    formula: 'jobs.schedule',
    id: 'jobs.schedule:backup',
  });
  const { lines } = describeRunEnding(ended([failure]), nodeA, behind, 0);
  expect(lines.at(-1)).toContain('another operator apply');
  expect(lines.at(-1)).not.toContain('pushes these again');
});

test('a job hold names the missing approval or the unsupported condition', () => {
  const approval = describeHoldReason({
    jobApproval: true,
    kind: 'requires-held',
    operation: 'approval to install a recurring command as another account',
  });
  expect(approval).toContain('--sudo --approve-jobs');
  expect(approval).toContain('--approve-jobs --digest');
  expect(held('jobs:No desktop session is available.')).toBe('No desktop session is available.');
});

test('a placed operation shows the uses and scopes that placed it and why it waits', () => {
  const trace = {
    at: 'recipes.t3-project.steps.register',
    requires: [
      {
        step: 'api.source.clone',
        through: ['recipes.git-checkout.expose.directory', 'use.api.compose.editor.with.directory'],
      },
    ],
    uses: [
      {
        at: 'use.api',
        recipe: 'development-project',
        recipeScopes: ['base'],
        scopes: ['tag-a', 'tag-b'],
      },
      {
        at: 'use.api.compose.editor',
        recipe: 't3-project',
        recipeScopes: ['base'],
        scopes: ['tag-a', 'tag-b'],
      },
    ],
  };
  const operation = {
    attended: false,
    barrier: false,
    formula: 'scripts.step',
    formulaVersion: 2,
    id: 'scripts.step:api.editor.register',
    requires: ['scripts.step:api.source.clone'],
  };
  const lines = describePlan({
    basis: { log: newLogIdentity(), sequence: 1 },
    cannotApply: [],
    changes: [],
    held: [
      {
        description: 'check api.editor.register',
        id: operation.id,
        reason: { kind: 'attended' },
        trace,
      },
    ],
    node: nodeA,
    plannedAt: at,
    run: [{ description: 'check api.editor.register', operation, trace }],
  });
  const placed =
    '    placed by use.api in tag-a and tag-b (recipe development-project from base) › use.api.compose.editor in tag-a and tag-b (recipe t3-project from base), at recipes.t3-project.steps.register';
  const waits =
    '    waits for api.source.clone through recipes.git-checkout.expose.directory › use.api.compose.editor.with.directory';
  expect(lines).toEqual([
    'node-a matches its configuration; there is nothing to do.',
    'Operations to send (1):',
    '  check api.editor.register',
    placed,
    waits,
    'Held, not sent (1):',
    '  check api.editor.register: it is attended, and a report never starts an attended operation',
    placed,
    waits,
  ]);
});
