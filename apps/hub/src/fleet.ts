import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { authority, inventoryLimit, platform } from '@handspike/api/inventory.js';
import type { Groups } from '@handspike/api/inventory.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

const tag = z.string().min(1);
const selector = z.strictObject({
  nodes: z.array(nodeName).min(1).optional(),
  os: platform.optional(),
  tagsAny: z.array(tag).min(1).optional(),
});
const group = z.strictObject({ input: z.json(), on: selector.optional() });
const recipe = z.strictObject({ groups: z.record(tag, group), on: selector.optional() });
// The access commands own `ssh` and `devices`, and report mistakes in them.
const machine = authority.extend({ ssh: z.unknown().optional(), tags: z.array(tag) });
const workspace = z.strictObject({
  devices: z.unknown().optional(),
  nodes: z.record(nodeName, machine),
  recipes: z.record(nodeName, recipe),
});
export type Workspace = { fleet: string; host: Pick<Host, 'program' | 'spawn'> };

export function select(raw: unknown, name: string, previous: ReadonlySet<string> = new Set()) {
  const { nodes, recipes } = workspace.parse(raw);
  const selected = Object.hasOwn(recipes, name) ? recipes[name] : undefined;
  if (!selected) {
    throw new Error('Unknown recipe');
  }
  for (const rule of [selected, ...Object.values(selected.groups)]) {
    if (rule.on?.nodes?.some((id) => !Object.hasOwn(nodes, id))) {
      throw new Error('Unknown Node');
    }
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

// The compiler sees source, never operator credentials or the Hub's environment.
export async function resolveFleet(
  { fleet, host }: Workspace,
  name: string,
  previous?: ReadonlySet<string>,
) {
  const raw = await readFile(join(fleet, 'fleet.json'), 'utf8');
  const targets = select(JSON.parse(raw), nodeName.parse(name), previous);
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
  const code = result.stdout.text;
  const bundle = createHash('sha256').update(code).digest('hex');
  return {
    code,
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
