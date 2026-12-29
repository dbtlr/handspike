import { createHash } from 'node:crypto';

import type { Attempt, Preview, Step, StepResult } from '@handspike/api/changes.js';
import { changeTimeout } from '@handspike/api/changes.js';
import { inventoryLimit } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';

import type { connections } from './connections.js';
import { resolveFleet } from './fleet.js';
import { ownerOf } from './journal.js';
import type { Journal } from './journal.js';
import {
  close,
  lose,
  markSent,
  newWork,
  noteLoss,
  outcomeOf,
  reasons,
  replan,
  sumUp,
  withdraw,
} from './owed.js';
import type { Progress, Work } from './owed.js';
import { accountChanged, iso } from './runs.js';
import type { HubContext, Place, WorkContext } from './runs.js';

type Links = ReturnType<typeof connections>;
type Target = Awaited<ReturnType<typeof resolveFleet>>['targets'][number];
type Answer = Awaited<ReturnType<Links['read']>>;
type Row = { entry: Attempt; work: Work };

export const owners = ({ journals }: HubContext, recipe: string) =>
  new Set(Object.keys(journals.read(recipe).owners));

function baseline({ journals }: HubContext, recipe: string, target: Target) {
  const items = ownerOf(journals.read(recipe), target.node)?.items ?? {};
  const revision = createHash('sha256')
    .update(JSON.stringify([target.revision, items, target.otherGroups, target.withdrawal]))
    .digest('hex');
  return { items, revision };
}

/** Build the frames that plan and apply the changes of one Node from the same state. */
function commandFor(context: HubContext, recipe: string, code: string, target: Target) {
  const { items, revision } = baseline(context, recipe, target);
  return (handBack: boolean, reviewed?: Step[]): InventoryCommand => ({
    authority: target.authority,
    change: { handBack, managed: items, otherGroups: target.otherGroups, reviewed },
    code,
    groups: target.groups,
    id: crypto.randomUUID(),
    revision,
  });
}
// The two frames can fit individually while the combined apply cannot.
const tooLarge = (command: InventoryCommand) =>
  Buffer.byteLength(JSON.stringify(command)) > inventoryLimit;
const oversized = 'This apply exceeds the message limit. Reduce the plan size.';

async function preview(
  context: HubContext,
  recipe: string,
  code: string,
  target: Target,
  handBack: boolean,
): Promise<Preview> {
  const { authority: local, node, withdrawal } = target;
  const links = context.links();
  const command = commandFor(context, recipe, code, target);
  const task = command(handBack);
  const entry: Preview = {
    account: local.account,
    at: iso(context),
    handBack,
    kind: 'plan',
    node,
    planId: null,
    revision: task.revision,
    steps: [],
    withdrawal,
  };
  if (accountChanged(context, recipe, target)) {
    return { ...entry, reason: 'Restore the verified account and platform before planning.' };
  }
  const reply = await links.read(node, task);
  if (reply === 'interrupted') {
    const what = handBack ? 'releases what is no longer selected' : 'matches it to the workspace';
    const reason = `The Node is not connected. Applying this ID ${what} when it returns.`;
    return { ...entry, planId: crypto.randomUUID(), reason };
  }
  if (typeof reply === 'string' || !('kind' in reply) || reply.kind !== 'planned') {
    const reason =
      typeof reply === 'object' &&
      'kind' in reply &&
      (reply.kind === 'blocked' || reply.kind === 'invalid')
        ? reply.reason
        : 'Cannot plan. Check the Agent account, recipe and inputs.';
    const shown = typeof reply === 'object' && 'steps' in reply ? reply.steps : undefined;
    return { ...entry, reason, steps: shown ?? [] };
  }
  entry.steps = reply.steps;
  if (!links.canApply(node, local)) {
    entry.reason = 'Preview only. Connect with --allow-apply to authorize changes.';
  } else if (entry.steps.some((s) => s.action !== null)) {
    if (tooLarge(command(handBack, entry.steps))) {
      entry.reason = oversized;
    } else {
      entry.planId = crypto.randomUUID();
    }
  }
  return entry;
}

export async function plan(
  context: WorkContext,
  recipe: string,
  node: string | undefined,
  handBack: boolean,
) {
  if (handBack && !node) {
    throw new Error('Handback requires one Node');
  }
  const { code, targets } = await resolveFleet(context.workspace, recipe, owners(context, recipe));
  const selected = targets.filter((t) => !node || node === t.node);
  const entries = await Promise.all(
    selected.map((t) => preview(context, recipe, code, t, handBack)),
  );
  const names = new Set(selected.map((t) => t.node));
  for (const [id, saved] of Object.entries(context.journals.read(recipe).owners)) {
    if (!names.has(id) && (!node || node === id)) {
      entries.push({
        account: saved.authority.account,
        at: iso(context),
        handBack,
        kind: 'plan',
        node: id,
        planId: null,
        reason: reasons.undefined,
        revision: null,
        steps: [],
        withdrawal: true,
      });
    }
  }
  if (node && !entries.length) {
    throw new Error('Unknown target');
  }
  context.journals.update(recipe, (draft) => draft.entries.push(...entries));
  return { entries, recipe };
}

const findAttempt = ({ entries }: Journal, id: string) =>
  entries.find((e): e is Attempt => e.kind === 'apply' && e.planId === id);
const findPlan = ({ entries }: Journal, id: string) =>
  entries.find((e): e is Preview => e.kind === 'plan' && e.planId === id);
function findRow(journal: Journal, id: string): Row | undefined {
  const entry = findAttempt(journal, id);
  const work = journal.work[id];
  return entry && work ? { entry, work } : undefined;
}
export const readAttempt = ({ journals }: HubContext, recipe: string, id: string) =>
  findAttempt(journals.read(recipe), id)!;

/** Edit an owed attempt and save it with the management records. */
function change(
  context: HubContext,
  { key, recipe }: Place,
  edit: (row: Row, draft: Journal) => void,
) {
  const { journals } = context;
  if (!findRow(journals.read(recipe), key)) {
    return;
  }
  journals.update(recipe, (draft) => {
    const row = findRow(draft, key)!;
    edit(row, draft);
    const { entry, work } = row;
    const kept = ['owed', 'verified', 'unchanged', 'cancelled'].includes(entry.outcome);
    if (findPlan(draft, key)?.handBack && !kept && !work.withdrawn) {
      // A later apply would now remove what the operator asked to keep.
      withdrawApplies(draft, entry, iso(context), {
        reason: 'An earlier handback did not finish. Hand back again before you apply.',
        when: (other) => other.work.order > work.order && !other.handBack,
      });
    }
    dropEnded(draft);
  });
}
/** The work of an attempt ends with it. */
function dropEnded(draft: Journal) {
  draft.work = Object.fromEntries(
    Object.entries(draft.work).filter(([id]) => findAttempt(draft, id)?.outcome === 'owed'),
  );
}
function withdrawApplies(
  draft: Journal,
  { node }: Attempt,
  at: string,
  { reason, when }: { reason: string; when: (other: Row & { handBack: boolean }) => boolean },
) {
  for (const id of Object.keys(draft.work)) {
    const row = findRow(draft, id);
    const handBack = findPlan(draft, id)?.handBack === true;
    if (row?.entry.node === node && !row.work.withdrawn && when({ ...row, handBack })) {
      withdraw(row, at, 'cancelled', { cancelled: 'cancelled', reason });
    }
  }
}

export function withdrawApply(context: HubContext, place: Place, reason: string) {
  change(context, place, (row) =>
    withdraw(row, iso(context), 'cancelled', { cancelled: 'cancelled', reason }),
  );
}

/**
 * Spend a plan ID and save its attempt as owed. It replaces the older applies of that Node, except
 * a handback that it does not repeat. Nothing is sent yet.
 */
export function acceptApply(context: HubContext, order: number, { key, recipe }: Place) {
  const { journals } = context;
  return journals.update(recipe, (draft) => {
    const entry = findPlan(draft, key);
    if (!entry || draft.entries.findLast((e) => e.node === entry.node) !== entry) {
      throw new Error('Unknown, spent or superseded plan');
    }
    const { node, steps } = entry;
    const at = iso(context);
    const added: Attempt = {
      at,
      finishedAt: null,
      kind: 'apply',
      node,
      outcome: 'owed',
      planId: key,
      reason: reasons.queued,
      steps: steps.map((step) => ({ ...step, outcome: 'unattempted' })),
    };
    withdrawApplies(draft, added, at, {
      reason: 'A newer apply replaced it.',
      when: (older) => entry.handBack || !older.handBack,
    });
    draft.entries.push(added);
    draft.work[key] = newWork(order);
    dropEnded(draft);
    return { node, reviewed: steps.length > 0 };
  });
}

// Only a verified prefix can advance state. Never accept a result for an unreviewed key.
function commitResults({ entry, work }: Row, draft: Journal, results: StepResult[], at: string) {
  const { authority, keys } = work.sent!;
  const steps = keys.map((key) => entry.steps.find((s) => s.key === key)!);
  const items = new Map(Object.entries(ownerOf(draft, entry.node)?.items ?? {}));
  let stopped = false;
  for (const [index, result] of results.entries()) {
    const step = steps[index];
    if (!step || step.key !== result.key || stopped) {
      throw new Error('Unexpected step');
    }
    step.outcome = result.outcome;
    delete step.reasonForOutcome;
    if (result.outcome === 'verified') {
      step.after = result.after;
      if (result.state === null) {
        items.delete(result.key);
      } else {
        items.set(result.key, result.state);
      }
    } else {
      step.reasonForOutcome = result.reason;
      stopped = true;
    }
    noteLoss(work, step);
  }
  if (!stopped && results.length !== steps.length) {
    throw new Error('Missing step');
  }
  for (const step of steps.slice(results.length)) {
    step.outcome = 'unattempted';
    delete step.reasonForOutcome;
  }
  if (items.size) {
    draft.owners[entry.node] = { authority, items: Object.fromEntries(items) };
  } else {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete draft.owners[entry.node];
  }
  finish({ entry, work }, at);
}
function finish(row: Row, at: string) {
  const { withdrawn } = row.work;
  row.work.sent = null;
  const outcome = withdrawn ? 'cancelled' : outcomeOf(row.entry.steps);
  close(row, at, outcome, withdrawn ?? undefined);
}

/** Record the answer about an apply that was sent. After `stale` and `invalid` nothing ran. */
function settle(
  context: HubContext,
  place: Place,
  answer: Answer,
): 'settled' | 'stale' | 'invalid' {
  const at = iso(context);
  if (answer === 'unknown') {
    change(context, place, (row) => lose(row, at, { whole: true }));
    return 'settled';
  }
  const kind = typeof answer === 'object' && 'kind' in answer ? answer.kind : undefined;
  if (kind === 'stale' || kind === 'blocked' || kind === 'invalid') {
    const reason =
      typeof answer === 'object' && 'kind' in answer && answer.kind === 'blocked'
        ? answer.reason
        : 'Observed state changed. Plan again.';
    change(context, place, (row) => {
      for (const step of row.entry.steps) {
        if (row.work.sent?.keys.includes(step.key)) {
          step.outcome = 'unattempted';
          delete step.reasonForOutcome;
        }
      }
      row.work.sent = null;
      if (row.work.withdrawn) {
        close(row, at, 'cancelled', row.work.withdrawn);
      } else if (kind === 'blocked') {
        close(row, at, sumUp(row.entry.steps, 'refused'), reason);
      }
    });
    return kind === 'blocked' ? 'settled' : kind;
  }
  try {
    if (typeof answer !== 'object' || !('kind' in answer) || answer.kind !== 'applied') {
      throw new Error('Expected results');
    }
    const { results } = answer;
    // Check the results on a copy, so that a failed save is never taken for a bad answer.
    const journal = structuredClone(context.journals.read(place.recipe));
    commitResults(findRow(journal, place.key)!, journal, results, at);
    change(context, place, (row, draft) => commitResults(row, draft, results, at));
  } catch (error) {
    if (!(error instanceof Error) || !/^(?:Expected|Missing|Unexpected)/u.test(error.message)) {
      throw error;
    }
    change(context, place, (row) => {
      row.work.sent = null;
      close(row, at, 'uncertain', 'No verified reply. Check the Node and plan again.');
    });
  }
  return 'settled';
}

export async function collectApply(
  context: HubContext,
  place: Place,
): Promise<Progress | undefined> {
  const row = findRow(context.journals.read(place.recipe), place.key);
  if (!row?.work.sent) {
    return undefined;
  }
  const answer = await context.links().collect(row.entry.node, row.work.sent, changeTimeout);
  if (answer === 'interrupted') {
    return 'away';
  }
  settle(context, place, answer);
  return undefined;
}

/**
 * Take one owed apply as far as it goes now. While the Node stays on the connection it had when
 * the operator applied a reviewed plan, only those exact steps may run.
 */
export async function advanceApply(
  context: WorkContext,
  place: Place,
  reviewedOn: object | undefined,
): Promise<Progress> {
  const { journals } = context;
  const { key, recipe } = place;
  const find = () => findRow(journals.read(recipe), key);
  const end = (outcome: Attempt['outcome'], reason?: string): Progress => {
    change(context, place, (row) =>
      close(row, iso(context), sumUp(row.entry.steps, outcome), reason),
    );
    return 'ended';
  };
  const blocked = (reason: string): Progress => {
    if (find()?.entry.reason !== reason) {
      change(context, place, ({ entry }) => {
        entry.reason = reason;
      });
    }
    return 'blocked';
  };
  /** Resolve the workspace as it stands now, and check that the Node may still be changed. */
  async function prepare() {
    const known = owners(context, recipe);
    const fleet = await resolveFleet(context.workspace, recipe, known).catch(() => null);
    const row = find();
    if (!row) {
      return 'ended';
    }
    const { node } = row.entry;
    const links = context.links();
    const connection = links.connection(node);
    if (!connection) {
      return 'away';
    }
    const { handBack, revision, steps, withdrawal } = findPlan(journals.read(recipe), key)!;
    if (!fleet) {
      return blocked(reasons.broken);
    }
    const target = fleet.targets.find((t) => t.node === node);
    const exact = reviewedOn === connection;
    if (exact && (!target || target.withdrawal !== withdrawal)) {
      return end('stale', 'Workspace or target changed. Plan again.');
    }
    if (!fleet.nodes.has(node)) {
      return blocked(reasons.undefined);
    }
    if (!target) {
      return end('unchanged', 'The recipe no longer targets this Node and manages nothing there.');
    }
    const command = commandFor(context, recipe, fleet.code, target);
    const changed = accountChanged(context, recipe, target);
    if (exact && (changed || command(handBack).revision !== revision)) {
      return end('stale', 'Recipe, inputs or managed state changed. Plan again.');
    }
    if (changed) {
      return end('refused', 'Restore the verified account and platform first.');
    }
    if (!links.canApply(node, target.authority)) {
      return end('refused', 'Check the Agent account and --allow-apply.');
    }
    return {
      build: (reviewed?: Step[]) => command(handBack, reviewed),
      node,
      revision: command(handBack).revision,
      steps: exact ? steps : null,
    };
  }

  let ready = await prepare();
  let stale = false;
  for (;;) {
    if (typeof ready === 'string') {
      return ready;
    }
    const { build, node, revision } = ready;
    let { steps } = ready;
    if (!steps) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await context.links().read(node, build());
      if (!find()) {
        return 'ended';
      }
      if (answer === 'interrupted') {
        return 'away';
      }
      if (typeof answer === 'string' || !('kind' in answer) || answer.kind !== 'planned') {
        const kind = typeof answer === 'object' && 'kind' in answer ? answer : undefined;
        if (kind?.kind === 'invalid') {
          return blocked(kind.reason);
        }
        return kind?.kind === 'blocked'
          ? end('refused', kind.reason)
          : end('failed', 'Cannot plan. Check the Agent account, recipe and inputs.');
      }
      ({ steps } = answer);
      // Planning can take a minute. Nothing may act for a workspace that changed meanwhile.
      // eslint-disable-next-line no-await-in-loop
      const now = await prepare();
      if (typeof now === 'string' || now.revision !== revision) {
        ready = now;
        continue;
      }
    }
    const send = build(steps);
    const planned = steps;
    const keys = planned.filter((s) => s.action !== null).map((s) => s.key);
    change(context, place, (draft) => {
      const { authority, id } = send;
      replan(draft, planned, { whole: true });
      draft.entry.reason = reasons.active;
      if (!keys.length) {
        close(draft, iso(context), outcomeOf(draft.entry.steps));
      } else if (tooLarge(send)) {
        close(draft, iso(context), sumUp(draft.entry.steps, 'failed'), oversized);
      } else {
        markSent(draft, { authority, id, keys, revision });
      }
    });
    if (!find()) {
      return 'ended';
    }
    // eslint-disable-next-line no-await-in-loop
    const answer = await context.links().read(node, send);
    if (answer === 'interrupted') {
      return 'away';
    }
    const result = settle(context, place, answer);
    if (result === 'settled' || !find()) {
      return 'ended';
    }
    if (result === 'invalid') {
      return blocked(reasons.broken);
    }
    if (ready.steps || stale) {
      return end('stale', 'Observed state changed. Plan again.');
    }
    stale = true;
    // eslint-disable-next-line no-await-in-loop
    ready = await prepare();
  }
}
