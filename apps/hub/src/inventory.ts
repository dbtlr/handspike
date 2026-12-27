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
const records = z.array(record);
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
      return describe(name, saved, links, 'Workspace unavailable. Showing saved evidence.');
    }
    throw new Error('Invalid workspace');
  }
  const cached = new Map(saved?.map((row) => [row.node, row]));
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
    writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  }
  return describe(name, rows, links);
}

// One writer per recipe. A second refresh must not replace a newer snapshot.
export function inventoryEndpoint(dir: string, workspace: Workspace | undefined) {
  const active = new Set<string>();
  return async (raw: string, refresh: boolean, links: Links) => {
    const parsed = nodeName.safeParse(raw);
    if (!workspace || !parsed.success) {
      return new Response(null, { status: 400 });
    }
    const name = parsed.data;
    if (refresh && active.has(name)) {
      return new Response(null, { status: 429 });
    }
    if (refresh) {
      active.add(name);
    }
    try {
      return Response.json(await query(dir, workspace, links, name, refresh));
    } catch {
      return new Response(null, { status: 422 });
    } finally {
      if (refresh) {
        active.delete(name);
      }
    }
  };
}
