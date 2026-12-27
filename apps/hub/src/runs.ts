import { createHash } from 'node:crypto';

import type { InventoryCommand } from '@handspike/api/inventory.js';
import type { Item, Run, Runs, RunStep, TaskItemResult } from '@handspike/api/tasks.js';

import { openJournal } from './changes.js';
import type { connections } from './connections.js';
import { knownSubjects, saveChecks } from './findings.js';
import type { resolveFleet, TaskCall } from './fleet.js';
import type { Lifetime, RunStore } from './run-store.js';

type Links = ReturnType<typeof connections>;
type Fleet = Awaited<ReturnType<typeof resolveFleet>>;
type Target = Fleet['targets'][number];
type Journal = ReturnType<typeof openJournal>;
export type RunContext = {
  dir: string;
  lifetime: Lifetime;
  links: () => Links;
  now: () => number;
  runs: RunStore;
};
export type RunSpec = {
  calls: TaskCall[];
  fleet: Fleet;
  node?: string | undefined;
  /** Called once every entry is saved, before anything is sent. */
  onSaved?: () => void;
  preview: boolean;
  recipe: string;
  trigger: Run['trigger'];
};

const iso = ({ now }: RunContext) => new Date(now()).toISOString();

function outcomeOf(steps: RunStep[]): Run['outcome'] {
  const acted = steps.filter((s) => s.action !== null).map((s) => s.outcome);
  if (acted.includes('uncertain')) {
    return 'uncertain';
  }
  if (!acted.length) {
    return 'unchanged';
  }
  if (acted.every((o) => o === 'verified')) {
    return 'verified';
  }
  return acted.includes('verified') ? 'partial' : 'failed';
}
function outcomeOfChecks(checks: NonNullable<Run['checks']>): Run['outcome'] {
  const all = Object.values(checks).map((c) => c.outcome);
  if (all.every((o) => o === 'complete')) {
    return 'verified';
  }
  return all.includes('complete') ? 'partial' : 'failed';
}

/** Update records this recipe already manages. A task never adds or releases one. */
function commit(journal: Journal, target: Target, key: string, result: TaskItemResult) {
  const owner = journal.owners.get(target.node);
  const own = result.outcome === 'verified' ? [{ key, state: result.state }] : [];
  const changes = [...own, ...(result.also ?? [])].filter((c) => c.state !== undefined);
  if (changes.some((c) => c.state === null || !owner || !Object.hasOwn(owner.items, c.key))) {
    return false;
  }
  if (owner && changes.length) {
    const items = { ...owner.items, ...Object.fromEntries(changes.map((c) => [c.key, c.state!])) };
    journal.owners.set(target.node, { ...owner, items });
  }
  return changes.length > 0 ? 'changed' : 'same';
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

async function runTask(
  context: RunContext,
  spec: RunSpec,
  target: Target,
  { entry, journal, save }: { entry: Run; journal: Journal; save: () => void },
) {
  const { dir, lifetime } = context;
  const { fleet, preview, recipe, trigger } = spec;
  const { authority, groups, node, otherGroups } = target;
  const owner = journal.owners.get(node);
  const end = (outcome: Run['outcome'], reason?: string) => {
    entry.outcome = outcome;
    if (reason) {
      entry.reason = reason;
    } else {
      delete entry.reason;
    }
  };
  const links = context.links();
  const connection = links.connection(node);
  if (!connection) {
    end(trigger.kind === 'schedule' ? 'missed' : 'refused', 'The Node was not connected.');
    return;
  }
  if (
    owner &&
    (owner.authority.os !== authority.os || owner.authority.account !== authority.account)
  ) {
    end('refused', 'Restore the verified account and platform first.');
    return;
  }
  const command = (item?: Item): InventoryCommand => ({
    authority,
    code: fleet.code,
    groups,
    id: crypto.randomUUID(),
    revision: entry.revision,
    task: {
      input: entry.input,
      item,
      known: knownSubjects(dir, recipe, node, entry.task),
      managed: journal.owners.get(node)?.items ?? {},
      name: entry.task,
      otherGroups,
      preview,
      schedule: trigger.kind === 'schedule' ? trigger.name : null,
      settings: fleet.settings,
    },
  });
  const reply = await links.read(node, command());
  if (reply === 'refused') {
    const flags = trigger.kind === 'schedule' ? ' and --allow-scheduled' : '';
    end('refused', `Check the Agent account, --allow-apply${flags}.`);
    return;
  }
  if (typeof reply === 'string' || !('kind' in reply)) {
    end('failed', 'The Node gave no valid answer. It may be busy or have lost its connection.');
    return;
  }
  if (reply.kind === 'blocked') {
    end('refused', reply.reason);
    return;
  }
  if (reply.kind === 'checks') {
    if (lifetime.closed) {
      throw new Error('Hub stopped');
    }
    entry.checks = saveChecks(
      dir,
      recipe,
      { node, task: entry.task, time: iso(context) },
      reply.checks,
    );
    end(outcomeOfChecks(entry.checks));
    return;
  }
  if (reply.kind !== 'items') {
    end('failed', 'The Node gave no valid answer.');
    return;
  }
  const quiet = reply.items.filter((i) => i.action === null && !i.held);
  entry.quiet = quiet.length;
  entry.steps = (preview ? reply.items : reply.items.filter((i) => !quiet.includes(i))).map(
    (item) => Object.assign(item, { outcome: 'unattempted' as const }),
  );
  const actions = entry.steps.filter((s) => s.action !== null);
  if (preview) {
    end(actions.length ? 'planned' : 'unchanged');
    return;
  }
  for (const step of actions) {
    if (links.connection(node) !== connection) {
      end(outcomeOf(entry.steps), 'The connection was lost before every item ran.');
      return;
    }
    const { outcome: _outcome, ...item } = step;
    step.outcome = 'uncertain';
    step.reasonForOutcome = 'No verified reply. Check the Node.';
    save();
    // Each item waits for the previous result to be saved.
    // eslint-disable-next-line no-await-in-loop
    const answer = await links.read(node, command(item));
    if (typeof answer === 'object' && 'kind' in answer && answer.kind === 'acted') {
      const committed = commit(journal, target, step.key, answer.result);
      if (committed) {
        record(step, answer.result);
        if (committed === 'changed') {
          journal.save(lifetime);
        }
      }
    }
    save();
    if (outcomeOf([step]) === 'uncertain') {
      break;
    }
  }
  end(outcomeOf(entry.steps));
}

const pending = {
  outcome: 'uncertain',
  reason: 'The Hub recorded no end for this task. Check the Node.',
} as const;
const later = {
  outcome: 'skipped',
  reason: 'An earlier task on this Node did not finish successfully.',
} as const;

/** Carry out one request or due time. Nodes run side by side, and each runs its tasks in order. */
export async function runTasks(context: RunContext, spec: RunSpec): Promise<Runs> {
  const { calls, fleet, node, preview, recipe, trigger } = spec;
  const id = crypto.randomUUID();
  // Nodes run side by side and share one management record.
  const journal = openJournal(context.dir, recipe);
  const targets = fleet.targets.filter((t) => !t.withdrawal && (!node || node === t.node));
  if (node && !targets.length) {
    throw new Error('Unknown target');
  }
  const lists = targets.map((target) => {
    const at = iso(context);
    const entries = calls.map(({ input, task }, index) => {
      const revision = createHash('sha256')
        .update(JSON.stringify([target.revision, target.otherGroups, fleet.settings, task, input]))
        .digest('hex');
      const entry: Run = {
        account: target.authority.account,
        at,
        finishedAt: index === 0 ? null : at,
        id,
        input,
        kind: 'run',
        node: target.node,
        ...(index === 0 ? pending : later),
        quiet: 0,
        revision,
        steps: [],
        task,
        trigger,
      };
      const key = `${id}/${target.node}/${index}`;
      const save = () => {
        if (!preview) {
          context.runs.save(recipe, [[key, entry]]);
        }
      };
      return { entry, key, save };
    });
    return { entries, target };
  });
  // An interruption must leave every task on record: the first one uncertain, the later ones skipped.
  if (!preview) {
    const all = lists.flatMap(({ entries }) => entries);
    context.runs.save(
      recipe,
      all.map(({ entry, key }) => [key, entry]),
    );
  }
  spec.onSaved?.();
  // Every Node must end before the Hub can start other work, even when one of them cannot be saved.
  const ended = await Promise.allSettled(
    lists.map(async ({ entries, target }) => {
      for (const task of entries) {
        const { entry, save } = task;
        Object.assign(entry, {
          at: iso(context),
          finishedAt: null,
          ...pending,
        } satisfies Partial<Run>);
        save();
        // eslint-disable-next-line no-await-in-loop
        await runTask(context, spec, target, { ...task, journal });
        entry.finishedAt = iso(context);
        save();
        if (entry.outcome !== 'verified' && entry.outcome !== 'unchanged') {
          return;
        }
      }
    }),
  );
  const failed = ended.find((result) => result.status === 'rejected');
  if (failed) {
    throw failed.reason;
  }
  return { entries: lists.flatMap(({ entries }) => entries.map((e) => e.entry)), recipe };
}
