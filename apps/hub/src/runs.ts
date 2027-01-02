import { createHash } from 'node:crypto';

import { changeWait } from '@handspike/api/changes.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { taskTimeout } from '@handspike/api/tasks.js';
import type { Item, Run, Runs, RunStep, TaskItemResult } from '@handspike/api/tasks.js';

import type { Connection, connections } from './connections.js';
import { knownSubjects, saveChecks } from './findings.js';
import { allowsNode, definitionOf, readSchedules, resolveFleet } from './fleet.js';
import type { TaskCall, Workspace } from './fleet.js';
import { ownerOf } from './journal.js';
import type { JournalStore } from './journal.js';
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
  unattempted,
  withdraw,
} from './owed.js';
import type { Progress } from './owed.js';
import type { Lifetime, OwedRun, RunStore } from './run-store.js';

type Links = ReturnType<typeof connections>;
type Fleet = Awaited<ReturnType<typeof resolveFleet>>;
type Target = Fleet['targets'][number];
type Answer = Awaited<ReturnType<Links['read']>>;
export type HubContext = {
  dir: string;
  journals: JournalStore;
  lifetime: Lifetime;
  links: () => Links;
  now: () => number;
  runs: RunStore;
};
export type WorkContext = HubContext & { workspace: Workspace };
type Selected = Pick<Target, 'authority' | 'node' | 'withdrawal'>;
type Request<T extends Selected> = {
  calls: TaskCall[];
  node?: string | undefined;
  recipe: string;
  /** The definition of the schedule that asks, for a scheduled run. */
  schedule?: string;
  targets: T[];
  trigger: Run['trigger'];
};

export const iso = ({ now }: HubContext) => new Date(now()).toISOString();

function outcomeOfChecks(checks: NonNullable<Run['checks']>): Run['outcome'] {
  const all = Object.values(checks).map((c) => c.outcome);
  if (all.every((o) => o === 'complete')) {
    return 'verified';
  }
  return all.includes('complete') ? 'partial' : 'failed';
}

type StateChange = { key: string; state?: Item['state'] };
/** Update records this recipe already manages. A task never adds or releases one. */
function commit({ journals }: HubContext, recipe: string, node: string, changes: StateChange[]) {
  const items = ownerOf(journals.read(recipe), node)?.items ?? {};
  const changed = changes.filter((c) => c.state !== undefined);
  if (changed.some((c) => c.state === null || !Object.hasOwn(items, c.key))) {
    return false;
  }
  if (changed.length) {
    journals.update(recipe, ({ owners }) => {
      Object.assign(owners[node]!.items, Object.fromEntries(changed.map((c) => [c.key, c.state!])));
    });
  }
  return true;
}

function record(step: RunStep, result: TaskItemResult) {
  step.outcome = result.outcome;
  if (result.also?.length) {
    step.also = result.also.map(({ after, before, key }) => ({ after, before, key }));
  }
  if (result.outcome === 'verified') {
    step.after = result.after;
    delete step.reasonForOutcome;
  } else {
    step.reasonForOutcome = result.reason;
  }
}

export type Place = { key: string; recipe: string };
/** A key is the run ID, the Node and the place of the task in the list. */
const indexOf = (key: string) => Number(key.slice(key.lastIndexOf('/') + 1));
const finished = (outcome: Run['outcome']) => outcome === 'verified' || outcome === 'unchanged';

/**
 * Change an owed entry in one step that is on disk when this returns. An entry that ends without
 * success takes the later tasks of its list with it. Returns nothing when it is no longer owed.
 */
function change(context: HubContext, { key, recipe }: Place, edit: (row: OwedRun) => void) {
  const { runs } = context;
  const found = runs.findOwed(recipe, key);
  if (!found) {
    return undefined;
  }
  const row = structuredClone(found);
  edit(row);
  const { entry, work } = row;
  if (entry.outcome === 'owed') {
    runs.save(recipe, [[key, entry, work]]);
    return row;
  }
  const at = iso(context);
  const later = finished(entry.outcome)
    ? []
    : runs
        .owed(recipe)
        .filter((r) => r.entry.id === entry.id && r.entry.node === entry.node)
        .filter((r) => indexOf(r.key) > indexOf(key))
        .map((r) => structuredClone(r));
  for (const next of later) {
    close(next, at, 'skipped', 'An earlier task on this Node did not finish successfully.');
  }
  runs.save(recipe, [[key, entry], ...later.map((r) => [r.key, r.entry] as [string, Run])]);
  return row;
}

export function withdrawRun(
  context: HubContext,
  place: Place,
  outcome: Run['outcome'],
  reason: string,
) {
  change(context, place, (row) =>
    withdraw(row, iso(context), outcome, { cancelled: 'cancelled', reason }),
  );
}

const updateAgent = 'Update the Agent. It did not announce support for schedules that name Nodes.';

type Asked = {
  item?: Item;
  /** The schedule names the Node at the time of this step. */
  named?: boolean;
  preview?: boolean;
};
function commandFor(context: HubContext, fleet: Fleet, target: Target, run: Run, recipe: string) {
  const { dir, journals } = context;
  const { authority, groups, node, otherGroups } = target;
  const { input, task, trigger } = run;
  const revision = createHash('sha256')
    .update(JSON.stringify([target.revision, otherGroups, fleet.settings, task, input]))
    .digest('hex');
  return ({ item, named, preview }: Asked): InventoryCommand => ({
    authority,
    code: fleet.code,
    groups,
    id: crypto.randomUUID(),
    revision,
    task: {
      input,
      item,
      known: knownSubjects(dir, recipe, node, task),
      managed: ownerOf(journals.read(recipe), node)?.items ?? {},
      name: task,
      otherGroups,
      preview: preview ?? false,
      schedule: trigger.kind === 'schedule' ? trigger.name : null,
      scheduleNamesNode: named || undefined,
      settings: fleet.settings,
    },
  });
}

export function accountChanged(
  { journals }: HubContext,
  recipe: string,
  { authority, node }: Selected,
) {
  const owner = ownerOf(journals.read(recipe), node);
  return (
    owner !== undefined &&
    (owner.authority.os !== authority.os || owner.authority.account !== authority.account)
  );
}

type Refusal = { outcome: Run['outcome']; reason: string };
const noAnswer = 'The Node gave no valid answer.';
/** The reason a task cannot go on after its first exchange with the Node. */
function refusal(answer: Answer, trigger: Run['trigger']): Refusal | undefined {
  if (answer === 'refused') {
    const flags = trigger.kind === 'schedule' ? ' and --allow-scheduled' : '';
    return { outcome: 'refused', reason: `Check the Agent account, --allow-apply${flags}.` };
  }
  if (typeof answer === 'string' || !('kind' in answer)) {
    return { outcome: 'failed', reason: noAnswer };
  }
  if (answer.kind === 'blocked' || answer.kind === 'invalid') {
    return { outcome: 'refused', reason: answer.reason };
  }
  return answer.kind === 'checks' || answer.kind === 'items'
    ? undefined
    : { outcome: 'failed', reason: noAnswer };
}

const isRefusal = (answer: { kind: string }): answer is { kind: string; reason: string } =>
  answer.kind === 'blocked' || answer.kind === 'invalid';
const isLeft = (step: RunStep) => step.action !== null && step.outcome === 'unattempted';
/** Record what the Agent answered about the action in flight. */
function settle(context: HubContext, place: Place, answer: Answer) {
  if (answer === 'unknown') {
    change(context, place, (row) => lose(row, iso(context), { whole: false }));
    return;
  }
  const row = context.runs.findOwed(place.recipe, place.key);
  const key = row?.work.sent?.keys[0];
  if (!row || key === undefined) {
    return;
  }
  let result: TaskItemResult = {
    outcome: 'uncertain',
    reason: 'No verified reply. Check the Node.',
  };
  if (typeof answer === 'object' && 'kind' in answer && answer.kind === 'acted') {
    const own = answer.result.outcome === 'verified' ? [{ key, state: answer.result.state }] : [];
    // The records come first. If the Hub stops in between, it collects the same result again.
    if (commit(context, place.recipe, row.entry.node, [...own, ...(answer.result.also ?? [])])) {
      ({ result } = answer);
    }
  } else if (typeof answer === 'object' && 'kind' in answer && isRefusal(answer)) {
    // The Node declined before the recipe acted.
    result = { outcome: 'failed', reason: answer.reason };
  }
  change(context, place, (draft) => {
    const { entry, work } = draft;
    const step = entry.steps.find((s) => s.key === key)!;
    record(step, result);
    noteLoss(work, step);
    work.sent = null;
    if (work.withdrawn) {
      close(draft, iso(context), 'cancelled', work.withdrawn);
    } else if (step.outcome === 'uncertain') {
      close(draft, iso(context), 'uncertain');
    } else if (!Object.keys(work.lost).length && !entry.steps.some(isLeft)) {
      close(draft, iso(context), outcomeOf(entry.steps));
    }
  });
}

/** Ask for the result of an action sent before. Nothing else may reach the Node until then. */
export async function collectRun(context: HubContext, place: Place): Promise<Progress | undefined> {
  const row = context.runs.findOwed(place.recipe, place.key);
  if (!row?.work.sent) {
    return undefined;
  }
  const { keys } = row.work.sent;
  const privileged = row.entry.steps.some((s) => s.privileged && keys.includes(s.key));
  const limit = privileged ? changeWait : taskTimeout;
  const answer = await context.links().collect(row.entry.node, row.work.sent, limit, privileged);
  if (answer === 'interrupted') {
    return 'away';
  }
  settle(context, place, answer);
  return undefined;
}

function block(context: HubContext, place: Place, reason: string): Progress {
  if (context.runs.findOwed(place.recipe, place.key)?.entry.reason !== reason) {
    change(context, place, (row) => {
      row.entry.reason = reason;
    });
  }
  return 'blocked';
}

export const unnamed = 'The schedule does not name this Node.';
/**
 * A schedule gives authority only while the workspace holds it, and only on the Nodes of its list
 * if it has one. Returns why a run must stop, or whether the list names the Node.
 */
async function checkSchedule(
  context: WorkContext,
  place: Place,
): Promise<Progress | { named: boolean }> {
  const { node, trigger } = context.runs.findOwed(place.recipe, place.key)?.entry ?? {};
  if (!node || trigger?.kind !== 'schedule') {
    return { named: false };
  }
  const configured = await readSchedules(context.workspace).catch(() => null);
  if (!configured || configured.invalid.has(place.recipe)) {
    return block(context, place, reasons.broken);
  }
  const now = configured.schedules.find(
    (s) => s.recipe === place.recipe && s.name === trigger.name,
  );
  const { work } = context.runs.findOwed(place.recipe, place.key) ?? {};
  const stands = work && now && definitionOf(now) === work.schedule;
  if (stands && allowsNode(now, node)) {
    return { named: now.nodes !== undefined };
  }
  const reason = stands ? unnamed : 'The schedule changed before it finished.';
  withdrawRun(context, place, 'skipped', reason);
  return 'ended';
}

function endRun(
  context: HubContext,
  place: Place,
  outcome: Run['outcome'],
  reason: string,
): Progress {
  change(context, place, (row) =>
    close(row, iso(context), sumUp(row.entry.steps, outcome), reason),
  );
  return 'ended';
}

type Turn = {
  command: ReturnType<typeof commandFor>;
  connection: Connection;
  place: Place;
  target: Target;
};
/** Send each action that is left, and save its result before the next one. */
async function act(context: WorkContext, { command, connection, place, target }: Turn) {
  for (;;) {
    const left = () => context.runs.findOwed(place.recipe, place.key)?.entry.steps.find(isLeft);
    // An edit can land while the Node plans or acts. Each action needs its schedule's authority.
    // eslint-disable-next-line no-await-in-loop
    const standing = left() ? await checkSchedule(context, place) : { named: false };
    if (typeof standing === 'string') {
      return standing;
    }
    const step = left();
    if (!step) {
      change(context, place, (draft) => close(draft, iso(context), outcomeOf(draft.entry.steps)));
      return 'ended';
    }
    const links = context.links();
    if (links.connection(target.node) !== connection) {
      return 'away';
    }
    // A list can appear after planning. Refuse before recording a send that never happened.
    if (standing.named && !connection.namedSchedules) {
      return endRun(context, place, 'refused', updateAgent);
    }
    const { outcome: _outcome, reasonForOutcome: _reason, also: _also, ...item } = step;
    const next = command({ item, ...standing });
    const { authority, id, revision } = next;
    change(context, place, (draft) =>
      markSent(draft, { authority, id, keys: [step.key], revision }),
    );
    // Each item waits for the previous result to be saved.
    // eslint-disable-next-line no-await-in-loop
    const answer = await links.read(target.node, next);
    if (answer === 'interrupted') {
      return 'away';
    }
    settle(context, place, answer);
  }
}

/** Take one owed task as far as it goes now. */
export async function advanceRun(context: WorkContext, place: Place): Promise<Progress> {
  const { recipe } = place;
  const end = (outcome: Run['outcome'], reason: string) => endRun(context, place, outcome, reason);
  const blocked = (reason: string) => block(context, place, reason);
  const fleet = await resolveFleet(context.workspace, recipe).catch(() => null);
  const standing = await checkSchedule(context, place);
  if (typeof standing === 'string') {
    return standing;
  }
  const row = context.runs.findOwed(recipe, place.key);
  if (!row) {
    return 'ended';
  }
  const { entry } = row;
  if (!fleet) {
    return blocked(reasons.broken);
  }
  if (!fleet.nodes.has(entry.node)) {
    return blocked(reasons.undefined);
  }
  const target = fleet.targets.find((t) => t.node === entry.node);
  if (!target || target.withdrawal) {
    return end('skipped', 'The recipe no longer targets this Node.');
  }
  if (accountChanged(context, recipe, target)) {
    return end('refused', 'Restore the verified account and platform first.');
  }
  const links = context.links();
  const connection = links.connection(entry.node);
  if (!connection) {
    return 'away';
  }
  if (standing.named && !connection.namedSchedules) {
    return end('refused', updateAgent);
  }
  const command = commandFor(context, fleet, target, entry, recipe);
  const first = command(standing);
  change(context, place, (draft) => {
    draft.entry.account = target.authority.account;
    draft.entry.reason = reasons.active;
    draft.entry.revision = first.revision;
  });
  const answer = await links.read(entry.node, first);
  if (!context.runs.findOwed(recipe, place.key)) {
    return 'ended';
  }
  if (answer === 'interrupted') {
    return 'away';
  }
  if (typeof answer === 'object' && 'kind' in answer && answer.kind === 'invalid') {
    return blocked(answer.reason);
  }
  const refused = refusal(answer, entry.trigger);
  if (refused) {
    return end(refused.outcome, refused.reason);
  }
  if (typeof answer === 'object' && 'kind' in answer && answer.kind === 'checks') {
    if (context.lifetime.closed) {
      throw new Error('Hub stopped');
    }
    const at = { node: entry.node, task: entry.task, time: iso(context) };
    const checks = saveChecks(context.dir, recipe, at, answer.checks);
    change(context, place, (draft) => {
      draft.entry.checks = checks;
      close(draft, iso(context), outcomeOfChecks(checks));
    });
    return 'ended';
  }
  if (typeof answer !== 'object' || !('kind' in answer) || answer.kind !== 'items') {
    return end('failed', noAnswer);
  }
  const { items } = answer;
  // Try the merge first: the records of finished items are saved before the entry says so.
  const { settled } = replan(structuredClone(context.runs.findOwed(recipe, place.key)!), items, {
    whole: false,
  });
  if (!commit(context, recipe, entry.node, settled)) {
    return end('failed', noAnswer);
  }
  change(context, place, (draft) => {
    draft.entry.quiet = replan(draft, items, { whole: false }).quiet;
  });
  return act(context, { command, connection, place, target });
}

function newEntry(context: HubContext, trigger: Run['trigger'], { authority, node }: Selected) {
  return (id: string, { input, task }: TaskCall): Run => ({
    account: authority.account,
    at: iso(context),
    finishedAt: null,
    id,
    input,
    kind: 'run',
    node,
    outcome: 'owed',
    quiet: 0,
    reason: reasons.queued,
    revision: null,
    steps: [],
    task,
    trigger,
  });
}
function chosen<T extends Selected>({ node, targets }: Request<T>) {
  const matching = targets.filter((t) => !t.withdrawal && (!node || node === t.node));
  if (node && !matching.length) {
    throw new Error('Unknown target');
  }
  return matching;
}

/** Save one request or due time as owed on each of its Nodes. Nothing is sent yet. */
export function acceptRun(context: HubContext, order: number, request: Request<Selected>) {
  const id = crypto.randomUUID();
  const added = chosen(request).flatMap((target) => {
    const create = newEntry(context, request.trigger, target);
    return request.calls.map((call, index) => ({
      entry: create(id, call),
      key: `${id}/${target.node}/${index}`,
    }));
  });
  if (added.length) {
    context.runs.save(
      request.recipe,
      added.map(({ entry, key }) => [key, entry, newWork(order, request.schedule)]),
    );
  }
  return { id, nodes: new Set(added.map((a) => a.entry.node)) };
}

/** Show what a task would do. A preview is never saved and never owed. */
export async function previewRun(
  context: HubContext,
  fleet: Fleet,
  request: Omit<Request<Target>, 'targets'>,
): Promise<Runs> {
  const { calls, recipe, trigger } = request;
  const links = context.links();
  const entries = await Promise.all(
    chosen({ ...request, targets: fleet.targets }).map(async (target): Promise<Run> => {
      const entry = newEntry(context, trigger, target)(crypto.randomUUID(), calls[0]!);
      const command = commandFor(context, fleet, target, entry, recipe)({ preview: true });
      const ended = (outcome: Run['outcome'], reason?: string): Run => {
        const { reason: _queued, ...rest } = entry;
        const { revision } = command;
        const done = { ...rest, finishedAt: iso(context), outcome, revision };
        return reason ? { ...done, reason } : done;
      };
      if (!links.connection(target.node)) {
        return ended('refused', reasons.absent);
      }
      if (accountChanged(context, recipe, target)) {
        return ended('refused', 'Restore the verified account and platform first.');
      }
      const answer = await links.read(target.node, command);
      const refused = refusal(answer, entry.trigger);
      if (refused) {
        return ended(refused.outcome, refused.reason);
      }
      if (typeof answer !== 'object' || !('kind' in answer) || answer.kind !== 'items') {
        return ended('failed', noAnswer);
      }
      const { items } = answer;
      entry.quiet = items.filter((i) => i.action === null && !i.held).length;
      entry.steps = items.map(unattempted);
      return ended(items.some((i) => i.action !== null) ? 'planned' : 'unchanged');
    }),
  );
  return { entries, recipe };
}
