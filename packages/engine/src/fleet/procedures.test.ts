import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { composeNodeVariables } from '../layers/compose.js';
import {
  failureChoice,
  loadProcedure,
  procedureNames,
  stageNodes,
  stageSteps,
} from './procedures.js';
import type { StageSelector, StepStage } from './procedures.js';
import { findHost, loadFleet } from './repo.js';

// The file format of docs/procedures.md, "Write a procedure".

function checkout(files: Readonly<Record<string, string>>) {
  const repo = makeScratchDirectory('procedure-fleet');
  mkdirSync(join(repo, 'fleet/procedures'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(repo, 'fleet/procedures', name), text);
  }
  return repo;
}

const load = async (text: string) => loadProcedure(checkout({ 'update.yaml': text }), 'update');

const stage = (steps: string, on = '{node: node-a}') =>
  `stages: [{name: only, on: ${on}, steps: [${steps}]}]`;

const rollout = (entries: string) =>
  `stages: [{name: only, on: {node: node-a}, rollout: [${entries}]}]`;

test('a rollout stage reads each kind of entry, with a file and a package as the Node names them', async () => {
  const { stages } = await load(`stages:
  - name: clients
    on: {tag: client}
    rollout:
      - use: api.source
      - step: site.clone
      - package: "brew:formula:homebrew/core/jq"
      - file: "~/bin//report"
      - key: site.config.editor
      - job: report-api
`);
  expect(stages).toEqual([
    {
      name: 'clients',
      on: { tag: 'client' },
      rollout: [
        { kind: 'use', name: 'api.source' },
        { kind: 'step', name: 'site.clone' },
        { kind: 'package', name: 'brew:formula:jq' },
        { kind: 'file', name: '~/bin/report' },
        { kind: 'key', name: 'site.config.editor' },
        { kind: 'job', name: 'report-api' },
      ],
    },
  ]);
});

test('a procedure reads its inputs, its stages and their steps in the order written', async () => {
  const procedure = await load(`inputs: [version, build-id]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: install
        inputs: {VERSION: "\${version}"}
        outputs: [place]
        check: exit 1
        apply: install
        elevation: root
        checkAs: user
        changesNetwork: true
        checkTimeoutSeconds: 5
        changeTimeoutSeconds: 6
      - name: migrate
        inputs: {PLACE: {step: install, output: place}}
        apply: migrate
  - name: clients
    on: {tag: client}
    steps: [{name: install, apply: install}]
`);
  expect(procedure).toEqual({
    inputs: ['version', 'build-id'],
    name: 'update',
    stages: [
      {
        name: 'server',
        on: { node: 'node-a' },
        steps: [
          {
            apply: 'install',
            changeTimeoutSeconds: 6,
            changesNetwork: true,
            check: 'exit 1',
            checkAs: 'user',
            checkTimeoutSeconds: 5,
            elevation: 'root',
            inputs: { VERSION: `\${version}` },
            name: 'install',
            outputs: ['place'],
          },
          {
            apply: 'migrate',
            changeTimeoutSeconds: 600,
            checkTimeoutSeconds: 30,
            inputs: { PLACE: { output: 'place', step: 'install' } },
            name: 'migrate',
            outputs: [],
          },
        ],
      },
      {
        name: 'clients',
        on: { tag: 'client' },
        steps: [
          {
            apply: 'install',
            changeTimeoutSeconds: 600,
            checkTimeoutSeconds: 30,
            inputs: {},
            name: 'install',
            outputs: [],
          },
        ],
      },
    ],
  });
});

test('a procedure may leave out its inputs', async () => {
  expect((await load(stage('{name: go, apply: go}'))).inputs).toEqual([]);
});

test.each([
  ['an empty file', '', /stages/u],
  ['no stages', 'stages: []', /stages/u],
  ['an unknown field', `down: x\n${stage('{name: go, apply: go}')}`, /down/u],
  ['an input name with a dot', `inputs: [a.b]\n${stage('{name: go, apply: go}')}`, /a\.b/u],
  ['a reserved input name', `inputs: [__proto__]\n${stage('{name: go, apply: go}')}`, /__proto__/u],
  ['an input named twice', `inputs: [a, a]\n${stage('{name: go, apply: go}')}`, /input a .*twice/u],
  [
    'a stage named twice',
    'stages: [{name: a, on: {node: n}, steps: [{name: s, apply: x}]}, {name: a, on: {node: n}, steps: [{name: s, apply: x}]}]',
    /stage a .*twice/u,
  ],
  [
    'a stage name that is not a procedure name',
    'stages: [{name: Big, on: {node: n}, steps: [{name: s, apply: x}]}]',
    /lowercase letter/u,
  ],
  [
    'a stage with both steps and rollout',
    'stages: [{name: a, on: {node: n}, rollout: [{use: x}], steps: [{name: s, apply: x}]}]',
    /stage a: .*either steps or rollout/u,
  ],
  [
    'a stage with neither steps nor rollout',
    'stages: [{name: a, on: {node: n}}]',
    /stage a: .*either steps or rollout/u,
  ],
  ['an empty rollout', rollout(''), /stage only: rollout/u],
  ['a rollout entry that is text', rollout('site'), /stage only, rollout entry #1: .*use, step/u],
  ['a rollout entry of no kind', rollout('{recipe: site}'), /rollout entry #1: .*use, step/u],
  ['a rollout entry of two kinds', rollout('{use: a, step: b}'), /rollout entry #1: .*use, step/u],
  ['a second entry without a name', rollout("{use: a}, {job: ''}"), /rollout entry #2: /u],
  [
    'a rollout entry that takes an input',
    `inputs: [name]\n${rollout(`{package: "apt:\${name}"}`)}`,
    /rollout entry package apt:\$\{name\}: .*cannot use the procedure's inputs/u,
  ],
  [
    'a package without its manager',
    rollout('{package: jq}'),
    /entry package jq: .*apt:<name>, mise:<name> or brew:<kind>:<name>/u,
  ],
  [
    'a Homebrew package without its kind',
    rollout('{package: "brew:jq"}'),
    /entry package brew:jq/u,
  ],
  [
    'a file outside the home folder',
    rollout('{file: /etc/hosts}'),
    /entry file \/etc\/hosts: .*~\//u,
  ],
  ['a use with an empty part', rollout('{use: api..source}'), /entry use api\.\.source: /u],
  ['no selector', 'stages: [{name: a, steps: [{name: s, apply: x}]}]', /stage a.*\bon\b/u],
  ['two selectors', stage('{name: go, apply: go}', '{node: n, tag: t}'), /stage only.*\bon\b/u],
  ['no steps', stage(''), /stage only.*steps/u],
  ['a step named twice', stage('{name: s, apply: x}, {name: s, apply: y}'), /step s .*twice/u],
  ['a step without an apply', stage('{name: s, check: x}'), /step s.*apply/u],
  ['a step with a state', stage('{name: s, apply: x, state: present}'), /step s.*no state/u],
  ['an empty down', stage("{name: s, apply: x, down: ' '}"), /step s.*down/u],
  [
    'a down and an output with a reserved name',
    stage('{name: s, check: x, apply: x, down: y, outputs: [HOME]}'),
    /step s.*output HOME/u,
  ],
  [
    'an unknown failure choice',
    `onFailure: retry\n${stage('{name: s, apply: x}')}`,
    /onFailure.*rollback.*stop/u,
  ],
  [
    'a down that takes an output from an action',
    stage(
      '{name: open, apply: x, outputs: [id]}, {name: use, apply: x, down: y, inputs: {ID: {step: open, output: id}}}',
    ),
    /stage only, step use: .*output id.*action open.*Have open write the value to a file/u,
  ],
  [
    'a down that takes an output that leads back to an action through a chain',
    stage(
      `{name: open, apply: x, outputs: [id]},
       {name: read, check: x, apply: x, outputs: [a], inputs: {ID: {step: open, output: id}}},
       {name: again, check: x, apply: x, outputs: [b], inputs: {A: {step: read, output: a}}},
       {name: use, check: x, apply: x, down: y, inputs: {FIRST: text, B: {step: again, output: b}}}`,
    ),
    /stage only, step use: .*output b.*step again.*action open.*Have open write the value to a file/u,
  ],
  [
    'a step with needsFacts',
    stage('{name: s, apply: x, needsFacts: []}'),
    /step s.*no needsFacts/u,
  ],
  ['an unknown step field', stage('{name: s, apply: x, retries: 2}'), /step s.*retries/u],
  ['checkAs without root', stage('{name: s, check: x, apply: x, checkAs: user}'), /checkAs/u],
  ['a reserved environment name', stage('{name: s, apply: x, inputs: {PATH: y}}'), /PATH/u],
  ['an output named twice', stage('{name: s, apply: x, outputs: [a, a]}'), /output/u],
  [
    'an output that an input hides',
    stage('{name: s, apply: x, inputs: {A: y}, outputs: [A]}'),
    /output A/u,
  ],
  [
    'a reference to a step below',
    stage(
      '{name: s, apply: x, inputs: {A: {step: t, output: o}}}, {name: t, apply: x, outputs: [o]}',
    ),
    /step s.*t is not above it/u,
  ],
  [
    'a reference to itself',
    stage('{name: s, apply: x, outputs: [o], inputs: {A: {step: s, output: o}}}'),
    /step s.*s is not above it/u,
  ],
  [
    'a reference to an undeclared output',
    stage('{name: s, apply: x}, {name: t, apply: x, inputs: {A: {step: s, output: o}}}'),
    /undeclared output o/u,
  ],
])('a procedure with %s is refused, naming the file', async (_what, text, message) => {
  const failed = load(text);
  await expect(failed).rejects.toThrow('fleet/procedures/update.yaml is invalid');
  await expect(failed).rejects.toThrow(message);
});

test('a step reads its down, which may take outputs of checked steps', async () => {
  const { stages } = await load(
    stage(
      `{name: a, check: x, apply: x, outputs: [o]},
       {name: b, check: x, apply: x, outputs: [HOME], inputs: {O: {step: a, output: o}}},
       {name: c, apply: x, down: "undo c", inputs: {O: {step: b, output: HOME}}}`,
    ),
  );
  expect((stages as StepStage[])[0]?.steps.map(({ down }) => down)).toEqual([
    undefined,
    undefined,
    'undo c',
  ]);
});

test('a failed step does what the operator chose, then the file, then what the downs call for', async () => {
  const plain = stage('{name: s, apply: x}');
  // The down is in a later stage than the first.
  const withDown = `stages:
  - {name: a, on: {node: n}, rollout: [{use: x}]}
  - {name: b, on: {node: n}, steps: [{name: s, apply: x}, {name: t, apply: x, down: y}]}`;
  expect(failureChoice(await load(plain))).toBe('stop');
  expect(failureChoice(await load(withDown))).toBe('rollback');
  const stops = await load(`onFailure: stop\n${withDown}`);
  expect(stops.onFailure).toBe('stop');
  expect(failureChoice(stops)).toBe('stop');
  expect(failureChoice(await load(`onFailure: rollback\n${plain}`))).toBe('rollback');
  expect(failureChoice(stops, 'rollback')).toBe('rollback');
  expect(failureChoice(await load(withDown), 'stop')).toBe('stop');
});

test('a reference to a step of another stage is refused', async () => {
  await expect(
    load(`stages:
  - {name: a, on: {node: n}, steps: [{name: s, apply: x, outputs: [o]}]}
  - {name: b, on: {node: n}, steps: [{name: t, apply: x, inputs: {A: {step: s, output: o}}}]}`),
  ).rejects.toThrow(/stage b, step t.*s is not above it in this stage/u);
});

test('a missing procedure names the ones the fleet declares', async () => {
  const repo = checkout({ 'backup.yaml': stage('{name: s, apply: x}'), 'notes.txt': '' });
  await expect(loadProcedure(repo, 'update')).rejects.toThrow(
    /No procedure named "update".*backup.*fleet\/procedures\/update\.yaml/u,
  );
  await expect(loadProcedure(repo, '../hosts/node-a')).rejects.toThrow(/No procedure named/u);
  expect(await procedureNames(repo)).toEqual(['backup']);
  expect(await procedureNames(makeScratchDirectory('no-procedures'))).toEqual([]);
});

function fleetWith(files: Readonly<Record<string, string>>) {
  const repo = checkout({});
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return repo;
}

const twoNodes = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [server]\n',
  'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client, server]\n',
};

test('a stage selects one Node by name or every Node with the tag, in order of name', async () => {
  const fleet = await loadFleet(fleetWith(twoNodes));
  const select = (on: StageSelector) =>
    stageNodes(fleet, 'update', { name: 'only', on }).map(({ name }) => name);
  expect(select({ node: 'node-b' })).toEqual(['node-b']);
  expect(select({ tag: 'server' })).toEqual(['node-a', 'node-b']);
  expect(() => select({ node: 'node-c' })).toThrow(/stage only: selects no Node.*node-c/u);
  expect(() => select({ tag: 'none' })).toThrow(/stage only: selects no Node.*tag none/u);
});

test('a step gets the procedure’s inputs and the variables its own Node composes', async () => {
  const repo = fleetWith({
    ...twoNodes,
    'fleet/procedures/update.yaml': `inputs: [version]
stages:
  - name: only
    on: {tag: server}
    steps:
      - name: go
        inputs:
          FILE: "\${paths.root}/v\${version}"
          LITERAL: "$\${version}"
          PORT: "\${port}"
        outputs: [place]
        apply: 'echo "\${version}"'
      - {name: use, inputs: {PLACE: {step: go, output: place}}, apply: x}
`,
    // Another part of the Node's configuration never affects a procedure.
    'layers/base/scripts.yaml': 'broken: {nonsense: true}\n',
    'layers/base/variables.yaml': 'version: hidden\nport: 8080\npaths: {root: /srv}\n',
    'layers/host-node-b/variables.yaml': 'paths: {root: /data}\n',
  });
  const fleet = await loadFleet(repo);
  const [only] = (await loadProcedure(repo, 'update')).stages as StepStage[];
  // The value itself looks like a reference, and is data.
  const value = `\${port}`;
  const steps = async (name: string) => {
    const host = findHost(fleet, name);
    const variables = await composeNodeVariables(repo, host);
    return stageSteps(variables, host, 'update', only!, new Map([['version', value]]));
  };
  expect(await steps('node-a')).toMatchObject([
    {
      apply: `echo "\${version}"`,
      inputs: { FILE: `/srv/v${value}`, LITERAL: `\${version}`, PORT: '8080' },
      name: 'go',
      procedure: 'update',
      stage: 'only',
    },
    { inputs: { PLACE: { output: 'place', step: 'go' } }, name: 'use' },
  ]);
  expect((await steps('node-b'))[0]?.inputs.FILE).toBe(`/data/v${value}`);
});

test('a reference to neither an input nor a variable of the Node is refused', async () => {
  const repo = fleetWith(twoNodes);
  const procedure = await load(stage(`{name: go, inputs: {A: "\${missing}"}, apply: x}`));
  const host = findHost(await loadFleet(repo), 'node-a');
  const variables = await composeNodeVariables(repo, host);
  const [only] = procedure.stages as StepStage[];
  expect(() => stageSteps(variables, host, 'update', only!, new Map())).toThrow(
    /fleet\/procedures\/update\.yaml: stage only, step go\.inputs\.A.*missing.*node-a/u,
  );
});

test('a file whose name is not a procedure name is refused, and so is a linked file', async () => {
  const repo = checkout({ '2nd.yaml': stage('{name: s, apply: x}') });
  await expect(loadProcedure(repo, '2nd')).rejects.toThrow(/lowercase letter first/u);
  symlinkSync(join(repo, 'fleet/procedures/2nd.yaml'), join(repo, 'fleet/procedures/linked.yaml'));
  await expect(loadProcedure(repo, 'linked')).rejects.toThrow(/symbolic link/u);
});
