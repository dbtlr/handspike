import { createHash } from 'node:crypto';
import {
  openSync,
  closeSync,
  fsyncSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { attempt, managed, preview as previewEntry } from '@handspike/api/changes.js';
import type { Attempt, Preview, StepResult } from '@handspike/api/changes.js';
import { nodeName } from '@handspike/api/connection.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { authority, inventoryLimit } from '@handspike/api/inventory.js';
import { z } from 'zod';

import type { connections } from './connections.js';
import { resolveFleet } from './fleet.js';
import type { Workspace } from './fleet.js';

type Links = ReturnType<typeof connections>;
type Target = Awaited<ReturnType<typeof resolveFleet>>['targets'][number];
const owner = z.strictObject({ authority, items: managed });
const journal = z.strictObject({
  entries: z.array(z.discriminatedUnion('kind', [previewEntry, attempt])),
  owners: z.record(nodeName, owner),
});
type Journal = z.infer<typeof journal>;
const now = () => new Date().toISOString();

export function openJournal(dir: string, name: string) {
  const path = join(dir, `changes-${name}.json`);
  const data: Journal = existsSync(path)
    ? journal.parse(JSON.parse(readFileSync(path, 'utf8')))
    : { entries: [], owners: {} };
  const owners = new Map(Object.entries(data.owners));
  function save(lifetime: { closed: boolean }) {
    if (lifetime.closed) {
      throw new Error('Hub stopped');
    }
    const tmp = `${path}.${crypto.randomUUID()}`;
    // A consumed ID must survive a crash before its command can reach the Node.
    const contents = JSON.stringify({ entries: data.entries, owners: Object.fromEntries(owners) });
    const file = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(file, contents);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(tmp, path);
    const directory = openSync(dir, 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  return { entries: data.entries, owners, save };
}
type Store = ReturnType<typeof openJournal>;

export function readJournal(dir: string, recipe: string, node?: string) {
  const { entries } = openJournal(dir, recipe);
  return node ? entries.filter((e) => e.node === node) : entries;
}

function baseline(store: Store, target: Target) {
  const previous = store.owners.get(target.node);
  const changed =
    previous &&
    (previous.authority.os !== target.authority.os ||
      previous.authority.account !== target.authority.account);
  const items = previous?.items ?? {};
  const revision = createHash('sha256')
    .update(JSON.stringify([target.revision, items, target.otherGroups, target.withdrawal]))
    .digest('hex');
  return { changed, items, revision };
}

async function preview(
  store: Store,
  links: Links,
  code: string,
  target: Target,
  handBack: boolean,
): Promise<Preview> {
  const { authority: local, node, groups, withdrawal } = target;
  const { changed, items, revision } = baseline(store, target);
  const entry: Preview = {
    account: local.account,
    at: now(),
    handBack,
    kind: 'plan',
    node,
    planId: null,
    revision,
    steps: [],
    withdrawal,
  };
  if (changed) {
    return { ...entry, reason: 'Restore the verified account and platform before planning.' };
  }
  const task: InventoryCommand = {
    authority: local,
    change: { handBack, managed: items, otherGroups: target.otherGroups },
    code,
    groups,
    id: crypto.randomUUID(),
    revision,
  };
  const reply = await links.read(node, task);
  if (typeof reply === 'string' || !('kind' in reply) || reply.kind !== 'planned') {
    const reason =
      typeof reply === 'object' && 'kind' in reply && reply.kind === 'blocked'
        ? reply.reason
        : 'Cannot plan. Check the Node connection, account, recipe and inputs.';
    return { ...entry, reason };
  }
  entry.steps = reply.steps;
  if (!links.canApply(node, local)) {
    entry.reason = 'Preview only. Connect with --allow-apply to authorize changes.';
  } else if (entry.steps.some((s) => s.action !== null)) {
    // The two preview frames can fit individually while their combined apply cannot.
    const applyTask = { ...task, change: { ...task.change, reviewed: entry.steps } };
    if (Buffer.byteLength(JSON.stringify(applyTask)) > inventoryLimit) {
      entry.reason = 'This apply exceeds the message limit. Reduce the plan size.';
    } else {
      entry.planId = crypto.randomUUID();
    }
  }
  return entry;
}

export async function plan(
  dir: string,
  workspace: Workspace,
  links: Links,
  recipe: string,
  node: string | undefined,
  handBack: boolean,
) {
  if (handBack && !node) {
    throw new Error('Handback requires one Node');
  }
  const store = openJournal(dir, recipe);
  const { code, targets } = await resolveFleet(workspace, recipe, new Set(store.owners.keys()));
  const selected = targets.filter((t) => !node || node === t.node);
  const entries = await Promise.all(selected.map((t) => preview(store, links, code, t, handBack)));
  const names = new Set(selected.map((t) => t.node));
  for (const [id, saved] of store.owners) {
    if (!names.has(id) && (!node || node === id)) {
      entries.push({
        account: saved.authority.account,
        at: now(),
        handBack,
        kind: 'plan',
        node: id,
        planId: null,
        reason: 'Restore the missing Node definition.',
        revision: null,
        steps: [],
        withdrawal: true,
      });
    }
  }
  if (node && !entries.length) {
    throw new Error('Unknown target');
  }
  store.entries.push(...entries);
  store.save(links);
  return { entries, recipe };
}

function attemptFor(entry: Preview, outcome: Attempt['outcome'], reason?: string): Attempt {
  return {
    at: now(),
    kind: 'apply',
    node: entry.node,
    outcome,
    planId: entry.planId!,
    reason,
    steps: entry.steps.map((step) => ({
      ...step,
      outcome: outcome === 'uncertain' && step.action ? 'uncertain' : 'unattempted',
    })),
  };
}

// Only a verified prefix can advance state. Never accept a result for an unreviewed key.
function commitResults(
  store: Store,
  entry: Preview,
  target: Target,
  results: StepResult[],
): Attempt {
  const report = attemptFor(entry, 'verified');
  const actions = report.steps.filter((s) => s.action !== null);
  const items = new Map(Object.entries(store.owners.get(entry.node)?.items ?? {}));
  let count = 0;
  for (const result of results) {
    const action = actions[count];
    if (!action || action.key !== result.key || report.outcome !== 'verified') {
      throw new Error('Unexpected step');
    }
    action.outcome = result.outcome;
    if (result.outcome === 'verified') {
      action.after = result.after;
      if (result.state === null) {
        items.delete(result.key);
      } else {
        items.set(result.key, result.state);
      }
    } else {
      action.reasonForOutcome = result.reason;
      report.outcome = result.outcome === 'failed' && count > 0 ? 'partial' : result.outcome;
    }
    count++;
  }
  if (report.outcome === 'verified' && count !== actions.length) {
    throw new Error('Missing step');
  }
  if (items.size) {
    store.owners.set(entry.node, { authority: target.authority, items: Object.fromEntries(items) });
  } else {
    store.owners.delete(entry.node);
  }
  return report;
}

export async function apply(
  dir: string,
  workspace: Workspace,
  links: Links,
  recipe: string,
  id: string,
) {
  const store = openJournal(dir, recipe);
  const entry = store.entries.find((e) => e.kind === 'plan' && e.planId === id);
  if (
    !entry ||
    entry.kind !== 'plan' ||
    store.entries.findLast((e) => e.node === entry.node) !== entry
  ) {
    throw new Error('Unknown, spent or superseded plan');
  }
  const { node, handBack, steps: reviewed } = entry;
  const fleet = await resolveFleet(workspace, recipe, new Set(store.owners.keys())).catch(
    () => null,
  );
  const target = fleet?.targets.find((t) => t.node === node);
  function finish(result: Attempt) {
    store.entries.push(result);
    store.save(links);
    return result;
  }
  if (!fleet || !target || target.withdrawal !== entry.withdrawal) {
    return finish(attemptFor(entry, 'stale', 'Workspace or target changed. Plan again.'));
  }
  const { items, changed, revision } = baseline(store, target);
  if (changed || revision !== entry.revision) {
    return finish(
      attemptFor(entry, 'stale', 'Recipe, inputs or managed state changed. Plan again.'),
    );
  }
  if (!links.canApply(node, target.authority)) {
    return finish(attemptFor(entry, 'refused', 'Check the connection, account and --allow-apply.'));
  }
  // Write the conservative outcome before dispatch. A crash must never leave a reusable ID.
  const interrupted = finish(
    attemptFor(entry, 'uncertain', 'No verified reply. Check the Node and plan again.'),
  );
  const reply = await links.read(node, {
    authority: target.authority,
    change: { handBack, managed: items, otherGroups: target.otherGroups, reviewed },
    code: fleet.code,
    groups: target.groups,
    id: crypto.randomUUID(),
    revision,
  });
  if (typeof reply === 'string' || !('kind' in reply) || reply.kind === 'planned') {
    return interrupted;
  }
  let result: Attempt;
  if (reply.kind === 'applied') {
    try {
      result = commitResults(store, entry, target, reply.results);
    } catch {
      return interrupted;
    }
  } else if (reply.kind === 'stale') {
    result = attemptFor(entry, 'stale', 'Observed state changed. Plan again.');
  } else if (reply.kind === 'blocked') {
    result = attemptFor(entry, 'refused', reply.reason);
  } else {
    return interrupted;
  }
  store.entries.pop();
  return finish(result);
}
