import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { record } from '@handspike/api/inventory.js';
import type { InventoryAnswer, InventoryRecord } from '@handspike/api/inventory.js';
import { z } from 'zod';

import type { connections } from './connections.js';
import { resolveFleet } from './fleet.js';
import type { Workspace } from './fleet.js';

type Links = ReturnType<typeof connections>;
// Keep the last target list distinct so workspace fallback never reveals excluded Nodes.
const records = z.strictObject({ current: z.array(record), excluded: z.array(record) });

function describe(
  recipe: string,
  rows: InventoryRecord[],
  links: Links,
  warning?: string,
): InventoryAnswer {
  const statuses = new Map(links.status().map(({ node, ...status }) => [node, status]));
  const entries = rows.map((row) => ({
    ...row,
    connection: statuses.get(row.node) ?? { lastSeen: null, status: 'unpaired' as const },
    historical:
      row.lastComplete !== null &&
      (Boolean(warning) ||
        row.latest?.outcome !== 'complete' ||
        row.revision !== row.lastComplete.revision),
  }));
  return { entries, recipe, warning };
}

async function query(
  dir: string,
  workspace: Workspace,
  links: Links,
  name: string,
  refresh: boolean,
) {
  const path = join(dir, `inventory-${name}.json`);
  const saved = existsSync(path) ? records.parse(JSON.parse(readFileSync(path, 'utf8'))) : null;
  const fleet = await resolveFleet(workspace, name).catch(() => null);
  if (!fleet) {
    if (!refresh && saved) {
      return describe(name, saved.current, links, 'Workspace unavailable. Showing saved evidence.');
    }
    throw new Error('Invalid workspace');
  }
  const history = saved ? [...saved.current, ...saved.excluded] : [];
  const cached = new Map(history.map((row) => [row.node, row]));
  const rows = await Promise.all(
    fleet.targets.map(async ({ node, revision, authority, groups }): Promise<InventoryRecord> => {
      const previous = cached.get(node);
      const lastComplete = previous?.lastComplete ?? null;
      if (!refresh) {
        return { lastComplete, latest: previous?.latest ?? null, node, revision };
      }
      const result = await links.read(node, {
        authority,
        code: fleet.code,
        groups,
        id: crypto.randomUUID(),
        revision,
      });
      const at = new Date().toISOString();
      if (typeof result === 'string') {
        return { lastComplete, latest: { at, outcome: result, revision }, node, revision };
      }
      const evidence = { ...result, receivedAt: at, revision };
      return result.coverage === 'partial'
        ? {
            lastComplete,
            latest: { at, outcome: 'partial', partial: evidence, revision },
            node,
            revision,
          }
        : { lastComplete: evidence, latest: { at, outcome: 'complete', revision }, node, revision };
    }),
  );
  if (refresh) {
    const tmp = `${path}.${crypto.randomUUID()}`;
    const selected = new Set(rows.map((row) => row.node));
    const excluded = history.filter((row) => !selected.has(row.node));
    writeFileSync(tmp, JSON.stringify({ current: rows, excluded }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  }
  return describe(name, rows, links);
}

// Agents can run one task at a time. Reject overlap before recording any attempts.
export function inventoryEndpoint(dir: string, workspace: Workspace | undefined) {
  let active = false;
  return async (raw: string, refresh: boolean, links: Links) => {
    const parsed = nodeName.safeParse(raw);
    if (!workspace || !parsed.success) {
      return new Response(null, { status: 400 });
    }
    const name = parsed.data;
    if (refresh && active) {
      return new Response(null, { status: 429 });
    }
    if (refresh) {
      active = true;
    }
    try {
      return Response.json(await query(dir, workspace, links, name, refresh));
    } catch {
      return new Response(null, { status: 422 });
    } finally {
      if (refresh) {
        active = false;
      }
    }
  };
}
