import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { record } from '@handspike/api/inventory.js';
import type { InventoryAnswer, InventoryRecord } from '@handspike/api/inventory.js';
import { runRequest } from '@handspike/api/tasks.js';
import type { History } from '@handspike/api/tasks.js';
import { z } from 'zod';

import { plan } from './changes.js';
import type { connections } from './connections.js';
import { listFindings } from './findings.js';
import { listTargets, resolveFleet } from './fleet.js';
import type { Workspace } from './fleet.js';
import { previewRun } from './runs.js';
import type { HubContext } from './runs.js';
import type { WorkSlot } from './slot.js';
import type { WorkQueue } from './work.js';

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
  { dir, lifetime }: HubContext,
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
        const outcome = result === 'refused' ? 'refused' : 'failed';
        return { lastComplete, latest: { at, outcome, revision }, node, revision };
      }
      if ('kind' in result) {
        throw new Error('Expected an observation');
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
  if (refresh && !lifetime.closed) {
    const tmp = `${path}.${crypto.randomUUID()}`;
    const selected = new Set(rows.map((row) => row.node));
    const excluded = history.filter((row) => !selected.has(row.node));
    writeFileSync(tmp, JSON.stringify({ current: rows, excluded }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  }
  return describe(name, rows, links);
}

type Filter = { node: string | undefined; owed: boolean };
function readHistory(
  { journals, runs }: HubContext,
  { present }: WorkQueue,
  recipe: string,
  { node, owed }: Filter,
): History {
  const entries = [...journals.read(recipe).entries, ...runs.entries(recipe)]
    .filter((e) => !node || e.kind === 'schedule' || e.node === node)
    .filter((e) => !owed || ('outcome' in e && e.outcome === 'owed'))
    .map((e) => (e.kind === 'apply' || e.kind === 'run' ? present(e) : e))
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { entries, recipe };
}

export type RecipeRequest = { body: string; method: string; url: URL };
/** These wait for their turn, or need none. The other writes are refused while the Hub is busy. */
const patient = /^\/(?:apply|cancel|run)\//u;
/** Serve recipe operations. */
export function recipeEndpoint(
  context: HubContext,
  queue: WorkQueue,
  slot: WorkSlot,
  workspace: Workspace | undefined,
) {
  const { dir } = context;
  async function answer({ body, method, url }: RecipeRequest, links: Links) {
    const [, operation, raw, ...rest] = url.pathname.split('/');
    const name = nodeName.parse(rest.length ? undefined : raw);
    const write = method === 'POST';
    const node = nodeName.optional().parse(url.searchParams.get('node') ?? undefined);
    if (operation === 'history' && !write) {
      return readHistory(context, queue, name, { node, owed: url.searchParams.has('owed') });
    }
    if (operation === 'findings' && !write) {
      const targets = workspace ? await listTargets(workspace, name).catch(() => null) : null;
      return listFindings(dir, name, targets && new Set(targets.map((t) => t.node)));
    }
    if (!workspace) {
      throw new Error('No workspace');
    }
    if (operation === 'inventory') {
      return query(context, workspace, links, name, write);
    }
    if (operation === 'plan' && write) {
      return plan({ ...context, workspace }, name, node, url.searchParams.has('handBack'));
    }
    if (operation === 'apply' && write) {
      return queue.apply(name, z.uuid().parse(url.searchParams.get('plan')));
    }
    if (operation === 'cancel' && write) {
      return queue.cancel(name, z.uuid().parse(url.searchParams.get('id')), node);
    }
    if (operation === 'run' && write) {
      const { input, node: only, preview, task } = runRequest.parse(JSON.parse(body));
      const trigger = { kind: 'operator' } as const;
      const request = { calls: [{ input, task }], node: only, recipe: name, trigger };
      if (preview) {
        return slot.turn(async () => {
          await queue.collectSent(only);
          return previewRun(context, await resolveFleet(workspace, name), request);
        });
      }
      const accepted = queue.accept({ ...request, targets: await listTargets(workspace, name) });
      await slot.turn(accepted.carryOut);
      return { entries: accepted.entries(), recipe: name };
    }
    throw new Error('Unknown operation');
  }
  return async (request: RecipeRequest, links: Links) => {
    const { pathname } = request.url;
    const immediate = request.method === 'POST' && !patient.test(pathname);
    if (immediate && slot.busy) {
      return new Response(null, { status: 429 });
    }
    if (!workspace && !/^\/(?:findings|history)\//u.test(pathname)) {
      return new Response(null, { status: 400 });
    }
    try {
      const work = async () => answer(request, links);
      const alone = async () => {
        await queue.collectSent(request.url.searchParams.get('node') ?? undefined);
        return work();
      };
      return Response.json(await (immediate ? slot.take(alone) : work()));
    } catch {
      return new Response(null, { status: 422 });
    }
  };
}
