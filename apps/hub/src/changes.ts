import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { Attempt, Confirmed, Preview, Step, StepResult } from '@handspike/api/changes.js';
import { changeWait } from '@handspike/api/changes.js';
import { inventoryLimit } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';

import type { connections } from './connections.js';
import { resolveFleet } from './fleet.js';
import { ownerOf } from './journal.js';
import type { Journal } from './journal.js';
import {
  close,
  leavesNothing,
  lose,
  markSent,
  newWork,
  noteLoss,
  outcomeOf,
  reasons,
  replan,
  settleDone,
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

function baseline(journal: Journal, target: Target) {
  const items = ownerOf(journal, target.node)?.items ?? {};
  const revision = createHash('sha256')
    .update(JSON.stringify([target.revision, items, target.otherGroups, target.withdrawal]))
    .digest('hex');
  return { items, revision };
}

/** Build the frames that plan and apply the changes of one Node from the same state. */
function commandFor(context: HubContext, recipe: string, code: string, target: Target) {
  const { items, revision } = baseline(context.journals.read(recipe), target);
  return (handBack: boolean, reviewed?: Step[], lost?: Step[]): InventoryCommand => ({
    authority: target.authority,
    change: { handBack, lost, managed: items, otherGroups: target.otherGroups, reviewed },
    code,
    groups: target.groups,
    id: crypto.randomUUID(),
    revision,
  });
}
// The two frames can fit individually while the combined apply cannot.
const tooLarge = (command: InventoryCommand) =>
  Buffer.byteLength(JSON.stringify(command)) > inventoryLimit;
/** Whether the Node answered that this recipe changes only what was reviewed. */
const requiresExact = (answer: Answer) =>
  typeof answer === 'object' && 'exact' in answer && answer.exact === true;
const absentExact = `The Node is not connected. ${reasons.unreviewed}`;
const oversized = 'This apply exceeds the message limit. Reduce the plan size.';

async function preview(
  context: HubContext,
  recipe: string,
  { bundle, code }: { bundle: string; code: string },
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
    ...(context.journals.read(recipe).exact === bundle ? { exact: true } : {}),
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
    if (entry.exact) {
      return { ...entry, reason: absentExact };
    }
    const what = handBack ? 'releases what is no longer selected' : 'matches it to the workspace';
    const reason = `The Node is not connected. Applying this ID ${what} when it returns.`;
    return { ...entry, planId: crypto.randomUUID(), reason };
  }
  if (requiresExact(reply)) {
    entry.exact = true;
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
  const fleet = await resolveFleet(context.workspace, recipe, owners(context, recipe));
  const selected = fleet.targets.filter((t) => !node || node === t.node);
  const entries = await Promise.all(
    selected.map((t) => preview(context, recipe, fleet, t, handBack)),
  );
  if (entries.some((entry) => entry.exact)) {
    // An absent Node was handled before another one answered that the recipe requires this.
    for (const entry of entries.filter((e) => e.planId && !e.steps.length)) {
      Object.assign(entry, { exact: true, planId: null, reason: absentExact });
    }
  }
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
  context.journals.update(recipe, (draft) => {
    draft.entries.push(...entries);
    if (entries.some((entry) => entry.exact)) {
      draft.exact = fleet.bundle;
    }
  });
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
    const kept =
      !entry.needsReview &&
      (['owed', 'verified', 'unchanged', 'cancelled'].includes(entry.outcome) ||
        leavesNothing(row));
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

/** Replace the records of these items. A null state releases one. */
function saveItems(
  draft: Journal,
  node: string,
  authority: Target['authority'],
  results: Pick<Confirmed, 'key' | 'state'>[],
) {
  const items = new Map(Object.entries(ownerOf(draft, node)?.items ?? {}));
  for (const { key, state } of results) {
    if (state === null) {
      items.delete(key);
    } else {
      items.set(key, state);
    }
  }
  if (items.size) {
    draft.owners[node] = { authority, items: Object.fromEntries(items) };
  } else {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete draft.owners[node];
  }
}

// Steps that run one after another end at the first that is not verified. A transaction gives every
// step a result. Never accept a result for an unreviewed key.
function commitResults(
  { entry, work }: Row,
  draft: Journal,
  { reason, results }: { reason?: string | undefined; results: StepResult[] },
  at: string,
) {
  const { authority, keys } = work.sent!;
  const steps = keys.map((key) => entry.steps.find((s) => s.key === key)!);
  const stopped = results.findIndex((result) => result.outcome !== 'verified');
  if (results.length !== steps.length && (stopped === -1 || stopped !== results.length - 1)) {
    throw new Error('Missing step');
  }
  for (const [index, result] of results.entries()) {
    const step = steps[index];
    if (!step || step.key !== result.key) {
      throw new Error('Unexpected step');
    }
    step.outcome = result.outcome;
    delete step.reasonForOutcome;
    if (result.outcome === 'verified') {
      step.after = result.after;
    } else {
      step.reasonForOutcome = result.reason;
    }
    noteLoss(work, step);
  }
  for (const step of steps.slice(results.length)) {
    step.outcome = 'unattempted';
    delete step.reasonForOutcome;
  }
  const verified = results.filter((result) => result.outcome === 'verified');
  saveItems(draft, entry.node, authority, verified);
  finish({ entry, work }, at, reason);
}
function finish(row: Row, at: string, reason?: string) {
  const { withdrawn } = row.work;
  row.work.sent = null;
  const summed = outcomeOf(row.entry.steps);
  // Every step is as reviewed, but something else on the Node is not as it was.
  const outcome = reason && summed === 'verified' ? 'partial' : summed;
  const both = [withdrawn, reason].filter(Boolean).join(' ');
  close(row, at, withdrawn ? 'cancelled' : outcome, both || undefined);
}

const nodeChanged = 'Observed state changed. Plan again.';
/** What the Node would do is not what was sent. Nothing ran. */
type Stale = { stale: string };

/** Record the answer about an apply that was sent. After `stale` and `invalid` nothing ran. */
function settle(context: HubContext, place: Place, answer: Answer): 'settled' | 'invalid' | Stale {
  const at = iso(context);
  if (answer === 'unknown') {
    change(context, place, (row) => lose(row, at, { whole: true }));
    return 'settled';
  }
  const kind = typeof answer === 'object' && 'kind' in answer ? answer.kind : undefined;
  if (kind === 'stale' || kind === 'blocked' || kind === 'invalid') {
    const reason =
      typeof answer === 'object' && 'reason' in answer && answer.reason
        ? answer.reason
        : nodeChanged;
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
    if (kind === 'stale') {
      return { stale: reason };
    }
    return kind === 'invalid' ? kind : 'settled';
  }
  try {
    if (typeof answer !== 'object' || !('kind' in answer) || answer.kind !== 'applied') {
      throw new Error('Expected results');
    }
    // Check the results on a copy, so that a failed save is never taken for a bad answer.
    const journal = structuredClone(context.journals.read(place.recipe));
    commitResults(findRow(journal, place.key)!, journal, answer, at);
    change(context, place, (row, draft) => commitResults(row, draft, answer, at));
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
  const { keys } = row.work.sent;
  const privileged = row.entry.steps.some((s) => s.privileged && keys.includes(s.key));
  const answer = await context
    .links()
    .collect(row.entry.node, row.work.sent, changeWait, privileged);
  if (answer === 'interrupted') {
    return 'away';
  }
  const result = settle(context, place, answer);
  const { exact } = findPlan(context.journals.read(place.recipe), place.key)!;
  // Without exact review the Hub plans once more, as after any stale plan.
  if (
    typeof result === 'object' &&
    exact &&
    findRow(context.journals.read(place.recipe), place.key)
  ) {
    change(context, place, (ended) =>
      conclude(ended, iso(context), 'stale', { needsReview: true, reason: result.stale }),
    );
  }
  return undefined;
}

/** End an attempt. Work that the approval does not cover needs a new review. */
function conclude(
  row: Row,
  at: string,
  outcome: Attempt['outcome'],
  { needsReview, reason }: { needsReview: boolean; reason?: string | undefined },
) {
  close(row, at, sumUp(row.entry.steps, outcome), reason);
  if (needsReview) {
    row.entry.needsReview = true;
  }
}

/** What both ways of continuing an owed apply share. */
function owedApply(context: WorkContext, place: Place) {
  const { journals } = context;
  const { key, recipe } = place;
  const find = () => findRow(journals.read(recipe), key);
  const end = (
    outcome: Attempt['outcome'],
    reason?: string,
    needsReview = outcome === 'stale',
  ): Progress => {
    change(context, place, (row) => conclude(row, iso(context), outcome, { needsReview, reason }));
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
  /** Resolve the workspace as it stands now, for a Node that is connected. */
  async function resolve() {
    const known = owners(context, recipe);
    const fleet = await resolveFleet(context.workspace, recipe, known).catch(() => null);
    const row = find();
    if (!row) {
      return 'ended';
    }
    const { node } = row.entry;
    const connection = context.links().connection(node);
    if (!connection) {
      return 'away';
    }
    if (!fleet) {
      return blocked(reasons.broken);
    }
    const target = fleet.targets.find((t) => t.node === node);
    return { connection, fleet, node, target, work: row.work };
  }
  /** Save that these steps are sent, then send them. */
  async function send(
    command: InventoryCommand,
    keys: string[],
    edit: (row: Row) => void,
  ): Promise<Progress | Stale> {
    const { authority, id, revision } = command;
    change(context, place, (row) => {
      edit(row);
      row.entry.reason = reasons.active;
      if (!keys.length) {
        close(row, iso(context), outcomeOf(row.entry.steps));
      } else if (tooLarge(command)) {
        conclude(row, iso(context), 'failed', { needsReview: false, reason: oversized });
      } else {
        markSent(row, { authority, id, keys, revision });
      }
    });
    const row = find();
    if (!row) {
      return 'ended';
    }
    const answer = await context.links().read(row.entry.node, command);
    if (answer === 'interrupted') {
      return 'away';
    }
    const result = settle(context, place, answer);
    if (result === 'settled' || !find()) {
      return 'ended';
    }
    return result === 'invalid' ? blocked(reasons.broken) : result;
  }
  return { blocked, end, find, resolve, send };
}
const actionsOf = (steps: Step[]) => steps.filter((s) => s.action !== null).map((s) => s.key);
/**
 * Whether the review allows this new plan as far as root is concerned. An apply that had or has a
 * privileged action runs only what was reviewed, and never partly under the recipe account. A step
 * need not show every input it acts on, so the revision must be the reviewed one too.
 */
function privilegedAsReviewed(
  { revision: approved, steps: reviewed }: Preview,
  planned: Step[],
  revision = approved,
) {
  const actions = planned.filter((s) => s.action !== null);
  if (!actions.length || ![...reviewed, ...actions].some((s) => s.privileged)) {
    return true;
  }
  // In the reviewed order. What is done by now may be missing between them.
  let next = 0;
  const inOrder = (step: Step) => {
    const found = reviewed.findIndex((r, index) => index >= next && isDeepStrictEqual(r, step));
    next = found + 1;
    return found !== -1;
  };
  return (
    revision === approved && actions.some((s) => s.privileged) && actions.every((s) => inOrder(s))
  );
}
const cannotApply = 'Check the Agent account and --allow-apply.';
const cannotPlan = 'Cannot plan. Check the Agent account, recipe and inputs.';

/**
 * Take one owed apply as far as it goes now. While the Node stays on the connection it had when
 * the operator applied a reviewed plan, only those exact steps may run.
 */
export async function advanceApply(
  context: WorkContext,
  place: Place,
  reviewedOn: object | undefined,
): Promise<Progress> {
  const { recipe } = place;
  const approved = findPlan(context.journals.read(recipe), place.key)!;
  if (approved.exact) {
    return advanceExact(context, place, approved);
  }
  const { blocked, end, find, resolve, send } = owedApply(context, place);
  /** Check that the Node may still be changed. */
  async function prepare() {
    const now = await resolve();
    if (typeof now === 'string') {
      return now;
    }
    const { connection, fleet, node, target } = now;
    const { handBack, revision, steps, withdrawal } = approved;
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
    // The revision covers the account and the platform, and a privileged change is bound to both.
    const unlike =
      steps.some((s) => s.privileged) && command(handBack).revision !== revision
        ? 'stale'
        : 'refused';
    if (changed) {
      return end(unlike, 'Restore the verified account and platform first.');
    }
    if (!context.links().canApply(node, target.authority)) {
      return end(unlike, cannotApply);
    }
    return {
      build: (reviewed?: Step[]) => command(handBack, reviewed),
      bundle: fleet.bundle,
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
    const { build, bundle, node, revision } = ready;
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
      const planned =
        typeof answer === 'object' && 'kind' in answer && answer.kind === 'planned'
          ? answer.steps
          : undefined;
      if (requiresExact(answer)) {
        context.journals.update(recipe, (draft) => {
          draft.exact = bundle;
        });
        if (approved.steps.length || Object.keys(find()!.work.lost).length) {
          return end('stale', 'The recipe now changes only what was reviewed with it. Plan again.');
        }
        if (!planned || actionsOf(planned).length) {
          return end('refused', reasons.unreviewed, true);
        }
      }
      if (!planned) {
        const kind = typeof answer === 'object' && 'kind' in answer ? answer : undefined;
        if (kind?.kind === 'invalid') {
          return blocked(kind.reason);
        }
        return kind?.kind === 'blocked' ? end('refused', kind.reason) : end('failed', cannotPlan);
      }
      steps = planned;
      // Planning can take a minute. Nothing may act for a workspace that changed meanwhile.
      // eslint-disable-next-line no-await-in-loop
      const now = await prepare();
      if (typeof now === 'string' || now.revision !== revision) {
        ready = now;
        continue;
      }
      if (!privilegedAsReviewed(approved, steps, revision)) {
        const outcome = approved.steps.length ? 'stale' : 'refused';
        // In one save, because work that is owed with a settled step could run that step again.
        change(context, place, (row) => {
          settleDone(row, planned, revision);
          const review = { needsReview: true, reason: reasons.privileged };
          conclude(row, iso(context), outcome, review);
        });
        return 'ended';
      }
    }
    const planned = steps;
    // eslint-disable-next-line no-await-in-loop
    const progress = await send(build(planned), actionsOf(planned), (row) => {
      const { settled } = replan(row, planned, { revision, whole: true });
      const looked = new Set(settled.map((item) => item.key));
      for (const step of row.entry.steps.filter((s) => looked.has(s.key))) {
        step.attribution = 'unconfirmed';
      }
    });
    if (typeof progress === 'string') {
      return progress;
    }
    if (ready.steps || stale) {
      return end('stale', progress.stale);
    }
    stale = true;
    // eslint-disable-next-line no-await-in-loop
    ready = await prepare();
  }
}

/** Record the lost steps that the recipe confirmed, and their managed state when it may be saved. */
function commitConfirmed(row: Row, draft: Journal, confirmed: Confirmed[], target: Target | null) {
  const { entry, work } = row;
  const found = confirmed.filter(({ key }) => Object.hasOwn(work.lost, key));
  for (const { after, key } of found) {
    const step = entry.steps.find((s) => s.key === key)!;
    delete work.lost[key];
    Object.assign(step, { after, attribution: 'unconfirmed', outcome: 'verified' });
    step.reasonForOutcome = reasons.checked;
  }
  if (target) {
    saveItems(draft, entry.node, target.authority, found);
    work.approval!.revision = baseline(draft, target).revision;
  }
}

/**
 * Take one owed apply of a recipe with exact review as far as it goes now. The approved steps are
 * its whole authority, so it never replaces them with a new plan.
 */
async function advanceExact(
  context: WorkContext,
  place: Place,
  approved: Preview,
): Promise<Progress> {
  const { recipe } = place;
  const { blocked, end, find, resolve, send } = owedApply(context, place);
  /** Compare everything that the Hub can read with the approval. */
  async function compare() {
    const now = await resolve();
    if (typeof now === 'string') {
      return now;
    }
    const { fleet, node, target, work } = now;
    if (!fleet.nodes.has(node)) {
      return blocked(reasons.undefined);
    }
    const { approval } = work;
    // Another account or machine cannot answer for the one that was asked.
    const asked = !approval || isDeepStrictEqual(target?.authority, approval.authority);
    const usable = asked ? target : undefined;
    const build = (reviewed?: Step[], lost?: Step[]) =>
      commandFor(context, recipe, fleet.code, usable!)(approved.handBack, reviewed, lost);
    const same =
      usable !== undefined && build().revision === (approval?.revision ?? approved.revision);
    return { build, node, same, target: usable, work };
  }

  const ready = await compare();
  if (typeof ready === 'string') {
    return ready;
  }
  const { build, node, same, target, work } = ready;
  const permitted = () => context.links().canApply(node, target!.authority);
  const open = approved.steps.filter(({ key }) => Object.hasOwn(work.lost, key));
  let { steps } = approved;
  if (open.length) {
    if (!target) {
      return end('stale', reasons.review);
    }
    const answer = await context.links().read(node, build(undefined, open));
    if (!find()) {
      return 'ended';
    }
    if (answer === 'interrupted') {
      return 'away';
    }
    const reply = typeof answer === 'object' && 'kind' in answer ? answer : undefined;
    if (reply?.kind === 'invalid') {
      return blocked(reply.reason);
    }
    const now = await compare();
    if (typeof now === 'string') {
      return now;
    }
    const planned = reply?.kind === 'planned' ? reply.steps : undefined;
    const confirmed = (reply && 'confirmed' in reply && reply.confirmed) || [];
    const matches = same && now.same;
    change(context, place, (row, draft) => {
      commitConfirmed(row, draft, confirmed, matches ? target : null);
      const done = !Object.keys(row.work.lost).length;
      if (!matches || done) {
        const reason = matches ? undefined : reasons.review;
        conclude(row, iso(context), 'verified', { needsReview: !matches, reason });
      }
    });
    const row = find();
    if (!row) {
      return 'ended';
    }
    if (!planned) {
      return end('failed', reply?.kind === 'blocked' ? reply.reason : cannotPlan);
    }
    if (!permitted()) {
      return end('refused', cannotApply);
    }
    const left = new Set(Object.keys(row.work.lost));
    const settled = new Set(actionsOf(approved.steps).filter((key) => !left.has(key)));
    steps = planned;
    // The Node plans a finished item too, as one that needs nothing.
    const rest = steps.filter((s) => s.action !== null || !settled.has(s.key));
    if (
      !isDeepStrictEqual(
        rest,
        approved.steps.filter((s) => !settled.has(s.key)),
      )
    ) {
      return end('stale', reasons.review);
    }
    // The revision was compared above, with the records that this apply saved itself.
    if (!privilegedAsReviewed(approved, steps)) {
      return end('stale', reasons.privileged);
    }
  } else if (!same) {
    return end('stale', reasons.review);
  } else if (!permitted()) {
    return end('refused', cannotApply);
  }
  // This reads the managed records again, which may have changed above.
  const command = build(steps);
  const { authority, revision } = command;
  const progress = await send(command, actionsOf(steps), (row) => {
    row.work.approval = { authority, revision };
  });
  return typeof progress === 'string' ? progress : end('stale', progress.stale);
}
