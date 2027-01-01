import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { authority, inventoryLimit, platform } from '@handspike/api/inventory.js';
import type { Groups } from '@handspike/api/inventory.js';
import { bundleDigest } from '@handspike/service/bundle-digest.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

const tag = z.string().min(1);
const selector = z.strictObject({
  nodes: z.array(nodeName).min(1).optional(),
  os: platform.optional(),
  tagsAny: z.array(tag).min(1).optional(),
});
const group = z.strictObject({ input: z.json(), on: selector.optional() });
export const taskCall = z.strictObject({ input: z.json().default({}), task: tag });
export type TaskCall = z.infer<typeof taskCall>;
const divides = (every: string) => {
  const count = Number.parseInt(every, 10);
  return count > 0 && (every.endsWith('h') ? 24 : 60) % count === 0;
};
const schedule = z
  .strictObject({
    daily: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u)
      .optional(),
    every: z
      .string()
      .regex(/^\d{1,2}[hm]$/u)
      .refine(divides)
      .optional(),
    /** Only names. A tag must not be able to bring a Node under a schedule. */
    on: z.strictObject({ nodes: z.array(nodeName).min(1) }).optional(),
    run: z.union([taskCall.transform((call) => [call]), z.array(taskCall).min(1)]),
  })
  .refine((s) => (s.daily === undefined) !== (s.every === undefined));
export type Schedule = z.infer<typeof schedule>;
const recipe = z.strictObject({
  groups: z.record(tag, group),
  on: selector.optional(),
  schedules: z.record(nodeName, schedule).default({}),
  settings: z.json().default({}),
});
const zone = z.string().refine((name) => {
  try {
    return Boolean(Temporal.Now.zonedDateTimeISO(name));
  } catch {
    return false;
  }
});
// The access commands own `ssh` and `devices`, and report mistakes in them.
const machine = authority.extend({ ssh: z.unknown().optional(), tags: z.array(tag) });
const workspace = z
  .strictObject({
    devices: z.unknown().optional(),
    nodes: z.record(nodeName, machine),
    recipes: z.record(nodeName, recipe),
    timeZone: zone.optional(),
  })
  .refine(
    (w) => w.timeZone || Object.values(w.recipes).every((r) => !Object.keys(r.schedules).length),
    'Schedules need a timeZone',
  );
export type Workspace = { fleet: string; host: Pick<Host, 'program' | 'spawn'> };

function namesMissingNode(selected: z.infer<typeof recipe>, nodes: object) {
  const { groups, schedules } = selected;
  return [selected, ...Object.values(groups), ...Object.values(schedules)].some((rule) =>
    rule.on?.nodes?.some((id) => !Object.hasOwn(nodes, id)),
  );
}

export function select(raw: unknown, name: string, previous: ReadonlySet<string> = new Set()) {
  const { nodes, recipes } = workspace.parse(raw);
  const selected = Object.hasOwn(recipes, name) ? recipes[name] : undefined;
  if (!selected) {
    throw new Error('Unknown recipe');
  }
  if (namesMissingNode(selected, nodes)) {
    throw new Error('Unknown Node');
  }
  return Object.entries(nodes).flatMap(([node, { os, tags, account }]) => {
    function matches(rule: z.infer<typeof selector> | undefined) {
      if (!rule) {
        return true;
      }
      if (rule.os && rule.os !== os) {
        return false;
      }
      return (
        (!rule.nodes && !rule.tagsAny) ||
        rule.nodes?.includes(node) ||
        rule.tagsAny?.some((t) => tags.includes(t))
      );
    }
    const withdrawal = !matches(selected.on);
    if (withdrawal && !previous.has(node)) {
      return [];
    }
    const groups: Groups = Object.create(null);
    const otherGroups: Groups = Object.create(null);
    for (const [key, value] of Object.entries(selected.groups)) {
      if (!withdrawal && matches(value.on)) {
        groups[key] = value.input;
      } else {
        otherGroups[key] = value.input;
      }
    }
    return [{ authority: { account, os }, groups, node, otherGroups, withdrawal }];
  });
}

/**
 * Every configured schedule, without building a recipe. A recipe in `invalid` has a selector that
 * names a missing Node, so its entry says nothing about its schedules until it is repaired.
 */
export async function readSchedules({ fleet }: Pick<Workspace, 'fleet'>) {
  const raw = await readFile(join(fleet, 'fleet.json'), 'utf8');
  const { nodes, recipes, timeZone } = workspace.parse(JSON.parse(raw));
  const schedules = Object.entries(recipes).flatMap(([name, entry]) =>
    Object.entries(entry.schedules).map(([key, { daily, every, on, run }]) => ({
      calls: run,
      name: key,
      /** The only Nodes that it may cover. Without a list it covers every target of the recipe. */
      nodes: on?.nodes,
      recipe: name,
      timing: { daily, every, timeZone: timeZone! },
    })),
  );
  const broken = Object.entries(recipes).filter(([, entry]) => namesMissingNode(entry, nodes));
  return { invalid: new Set(broken.map(([name]) => name)), schedules };
}
export type Schedules = Awaited<ReturnType<typeof readSchedules>>;
export type ConfiguredSchedule = Schedules['schedules'][number];
/** What a schedule does and when. Any change to it starts the schedule afresh. Its Nodes do not. */
export const definitionOf = ({ calls, timing }: ConfiguredSchedule) =>
  JSON.stringify([timing, calls]);

/** Whether the schedule may run on this Node, if its recipe targets it. */
export const allowsNode = ({ nodes }: Pick<ConfiguredSchedule, 'nodes'>, node: string) =>
  !nodes || nodes.includes(node);

/** The Nodes that a recipe targets now, or that one of its schedules covers, without building it. */
export async function listTargets({ fleet }: Workspace, name: string, scheduleName?: string) {
  const raw: unknown = JSON.parse(await readFile(join(fleet, 'fleet.json'), 'utf8'));
  const targets = select(raw, name);
  if (scheduleName === undefined) {
    return targets;
  }
  const nodes = workspace.parse(raw).recipes[name]?.schedules[scheduleName]?.on?.nodes;
  return targets.filter(({ node }) => allowsNode({ nodes }, node));
}

// The compiler sees source, never operator credentials or the Hub's environment.
/** The recipe with everything it imports, as every Node receives it. */
export async function buildRecipe({ fleet, host }: Workspace, name: string) {
  const child = host.spawn(
    host.program[0]!,
    [
      'build',
      '--no-macros',
      '--no-env-file',
      '--no-install',
      '--target=bun',
      '--format=esm',
      '--minify',
      join(fleet, 'recipes', `${name}.ts`),
    ],
    {
      cwd: '/',
      env: { BUN_BE_BUN: '1', PATH: '/usr/bin:/bin' },
      processGroup: true,
      signal: AbortSignal.timeout(15000),
      stderr: 'ignore',
    },
  );
  const result = await child.exited;
  if (
    result.kind !== 'exited' ||
    result.code !== 0 ||
    !result.stdout.bytes.length ||
    result.stdout.bytes.length > inventoryLimit
  ) {
    throw new Error('Build failed');
  }
  return result.stdout.text;
}

export async function resolveFleet(
  source: Workspace,
  name: string,
  previous?: ReadonlySet<string>,
) {
  const raw = await readFile(join(source.fleet, 'fleet.json'), 'utf8');
  const config: unknown = JSON.parse(raw);
  const targets = select(config, nodeName.parse(name), previous);
  const { settings } = workspace.parse(config).recipes[name]!;
  const code = await buildRecipe(source, name);
  const bundle = bundleDigest(code);
  return {
    bundle,
    code,
    nodes: new Set(Object.keys(workspace.parse(config).nodes)),
    settings,
    targets: targets.map(({ authority: local, groups, node, otherGroups, withdrawal }) => ({
      authority: local,
      groups,
      node,
      otherGroups,
      // Inventory identity includes only the original effective inputs.
      revision: createHash('sha256')
        .update(JSON.stringify([bundle, { authority: local, groups, node }]))
        .digest('hex'),
      withdrawal,
    })),
  };
}
