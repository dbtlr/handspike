import type { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { scriptDigest } from '@handspike/engine/formulas/scripts.js';
import { jobDigest } from '@handspike/engine/jobs/schema.js';
import type { Script } from '@handspike/engine/layers/scripts.js';
import type { PackageObservation } from '@handspike/engine/packages/schema.js';
import { selectionDigest } from '@handspike/engine/packages/selection.js';
import { z } from 'zod';

import { at, writeCheckout } from '../apply/fixture.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import type { StageRef } from '../database/releases.js';
import { composeNode } from '../fleet-node.js';
import { releaseOf } from './gate.js';

// Fixtures the tests of rollout stages share: a fleet whose `clients` stage lists what one recipe
// use places, and reports that show a Node with some of it.

/** Every formula the Hub plans with, as an Agent at its version reports them. */
export const allFormulas = [...builtInFormulas.values()].map(({ name, version }) => ({
  name,
  version,
}));

export const clientsProcedure = `stages:
  - name: clients
    on: {tag: client}
    rollout: [{use: tool}]
`;

/** A recipe use `tool` that places a file with `text`, and an unlisted file beside it. */
export const toolRecipe = (text: string, more = '') =>
  `recipes:\n  tool:\n    files:\n      "~/tool": {content: "${text}"}\n${more}use: {tool: {recipe: tool}}\n`;

export const clientNodes = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [client]\n',
  'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client]\n',
};

/** A checkout whose `update` procedure lists `tool` for node-a and node-b. */
export const clientCheckout = (files: Readonly<Record<string, string>> = {}) =>
  writeCheckout({
    ...clientNodes,
    'fleet/procedures/update.yaml': clientsProcedure,
    'layers/base/recipes.yaml': toolRecipe('v1'),
    ...files,
  });

/** A capture source's outcome as a report observes it. */
export const captured = (provider: string, data: object): JsonValue => ({
  data: z.json().parse(data),
  provider,
  status: 'captured',
  summary: provider,
});

/** The files a report observes, by path, each with its text. */
export const observedFiles = (
  files: Readonly<Record<string, string>>,
  /** The paths the Agent says it checks for drift, each for the text given. An older Agent says nothing. */
  checks?: Readonly<Record<string, string>>,
) => ({
  files: captured('files', {
    ...(checks && {
      checks: Object.entries(checks).map(([path, text]) => ({ path, sha256: sha256(text) })),
    }),
    files: Object.entries(files).map(([path, text]) => ({
      executable: false,
      exists: true,
      mode: 0o644,
      path,
      sha256: sha256(text),
      size: text.length,
    })),
  }),
});

/** The steps a report observes as settled under the digest of each declaration. */
export const observedSteps = (steps: readonly Script[]) => ({
  scripts: captured('scripts', {
    steps: steps.map((step) => ({
      digest: scriptDigest(step),
      status: 'settled',
      thing: `scripts.step:${step.name}`,
    })),
  }),
});

/** The guide on procedures. */
const guide = readFileSync(join(import.meta.dirname, '../../../../docs/procedures.md'), 'utf8');

/** The code block of the guide that starts with `start`. */
export const guideBlock = (start: string): string => {
  const block = guide.split('```').find((each) => each.replace(/^\w*\n/u, '').startsWith(start));
  if (block === undefined) {
    throw new Error(`docs/procedures.md has no block that starts with ${start}`);
  }
  return block.replace(/^\w*\n/u, '');
};

/** The fleet the guide's rollout example describes, with `node-b` and `node-c` as its clients. */
export const guideCheckout = () =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [service-client]\n',
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [service-client]\n',
    'fleet/procedures/update-service.yaml': guideBlock(
      '# fleet/procedures/update-service.yaml\nstages:',
    ),
    'layers/base/recipes.yaml': `recipes:
  service: {files: {"~/service.conf": {content: "2.4.0"}}}
  service-client:
    files: {"~/service-client.conf": {content: "version = 2.4.0"}}
    jobs:
      service-report:
        command: /usr/local/bin/service-client
        args: [report]
        log: ~/service-report.log
        schedule: {everyMinutes: 15}
`,
    'layers/host-node-a/recipes.yaml': 'use: {service: {recipe: service}}\n',
    'layers/tag-service-client/packages.yaml':
      'items: [{manager: apt, name: service-tools, version: 2.4.0-1}]\n',
    'layers/tag-service-client/recipes.yaml': 'use: {service-client: {recipe: service-client}}\n',
  });

/** A capture of the packages `found` names, or none, under the selection the folder now gives `node`. */
export async function observedPackages(
  checkout: string,
  node: string,
  found: Partial<NonNullable<PackageObservation['apt']>> = {},
) {
  const { packages } = await composeNode(checkout, node);
  const nothing = { checks: [], installed: false, markers: [], rows: [] };
  return {
    packages: captured('packages', {
      ...nothing,
      apt: {
        ...nothing,
        held: [],
        installed: true,
        interrupted: false,
        native: 'arm64',
        refreshedAt: at(0),
        removals: [],
        selection: selectionDigest(packages, 'apt'),
        ...found,
      },
      otherOwner: false,
      selection: selectionDigest(packages, 'brew'),
      writable: false,
    }),
  };
}

/** A report's observations of a client of that fleet that has the job, and neither the file nor the package. */
export async function guideClient(checkout: string, node: string) {
  const { jobs } = await composeNode(checkout, node);
  const job = jobs!.get('service-report')!;
  const rows = [
    {
      digest: jobDigest(job),
      installation: crypto.randomUUID(),
      installedAt: at(0),
      name: 'service-report',
      registered: true,
      schedule: { everyMinutes: 15 },
      system: false,
    },
  ];
  return {
    ...observedFiles({}),
    jobs: captured('jobs', { rows, session: true, zone: 'UTC' }),
    ...(await observedPackages(checkout, node)),
  };
}

/** Records the release a procedure run makes when it reaches the stage, for the folder as it is. */
export async function release(
  database: Database,
  checkout: string,
  { procedure = 'update', stage = 'clients' }: Partial<StageRef> = {},
) {
  const found = (await readRollouts(checkout)).find(
    (each) => each.procedure === procedure && each.stage === stage,
  )!;
  const run = newProcedureRunIdentity();
  procedureStore(database).record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity: run,
      inputs: {},
      onFailure: 'stop',
      procedure,
      stages: [
        {
          name: stage,
          nodes: [...found.nodes.keys()].map((node) => ({
            node: nodeIdentitySchema.parse(node),
            steps: [],
          })),
        },
      ],
    },
    at(1),
  );
  const store = releaseStore(database);
  store.replace({ procedure, stage }, releaseOf(found, store.of({ procedure, stage })), run, at(1));
  return run;
}
