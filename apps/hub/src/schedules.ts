import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Unstarted } from '@handspike/api/tasks.js';
import { z } from 'zod';

import { dueTimes } from './due.js';
import { definitionOf, listTargets, readSchedules, taskCall } from './fleet.js';
import type { ConfiguredSchedule, Schedules, Workspace } from './fleet.js';
import type { HubContext } from './runs.js';
import type { WorkSlot } from './slot.js';
import { aheadBy } from './work.js';
import type { WorkQueue } from './work.js';

const time = z.number().int();
const cursor = z.strictObject({
  calls: z.array(taskCall),
  definition: z.string(),
  /** How many history entries came before this definition. */
  from: z.number().int(),
  name: z.string(),
  recipe: z.string(),
  /** When the Hub first read this definition. An earlier time never runs late. */
  since: time,
  /** Every due time up to here has been handled. */
  through: time,
  timing: z.strictObject({
    daily: z.string().optional(),
    every: z.string().optional(),
    timeZone: z.string(),
  }),
  waiting: time.nullable(),
});
type Cursor = z.infer<typeof cursor>;
const stored = z.array(cursor);
const minute = 60 * 1000;
const lookBack = 31 * 24 * 60 * minute;
export type Clock = { everyMs: number; now: () => number };

const keyOf = ({ name, recipe }: { name: string; recipe: string }) => `${recipe}/${name}`;

const turnOf = (key: string, due: number) => `${key}/${due}`;
const iso = (ms: number) => new Date(ms).toISOString();
const passed = (c: Cursor, now: number) =>
  dueTimes(c.timing, Math.max(c.through, now - lookBack), now);

/** Decide which due times run, wait, are skipped or were missed. Of several missed times one runs. */
export function scheduler({
  clock,
  context,
  queue: work,
  slot,
  warn,
  workspace,
}: {
  clock: Clock;
  context: HubContext;
  queue: WorkQueue;
  slot: WorkSlot;
  warn: (message: string) => void;
  workspace: Workspace;
}) {
  const { dir, lifetime, runs } = context;
  const path = join(dir, 'schedules.json');
  const saved = existsSync(path) ? stored.parse(JSON.parse(readFileSync(path, 'utf8'))) : [];
  const cursors = new Map(saved.map((c) => [keyOf(c), c]));
  const running = new Set<string>();
  /** The waiting times that have a turn, by schedule and time. */
  const queued = new Set<string>();
  /** The waiting times whose turn ended without a start. The next periodic check tries again. */
  const resting = new Set<string>();
  /** The recipes whose entry was invalid at the last check. */
  let broken: ReadonlySet<string> = new Set();
  let failing = false;
  let invalid = false;
  let ticking: Promise<void> | undefined;

  function save() {
    if (lifetime.closed) {
      throw new Error('Hub stopped');
    }
    const tmp = `${path}.${crypto.randomUUID()}`;
    writeFileSync(tmp, JSON.stringify([...cursors.values()]), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  }
  function note(
    { from, name, recipe }: Cursor,
    outcome: Unstarted['outcome'],
    times: number[],
    reason: string,
  ) {
    if (!times.length) {
      return;
    }
    // A waiting time can be later than times that a clock correction brought back.
    const ordered = times.toSorted((a, b) => a - b);
    const first = iso(ordered[0]!);
    runs.save(recipe, [
      [
        `schedule/${name}/${from}/${first}`,
        {
          at: iso(clock.now()),
          count: times.length,
          first,
          kind: 'schedule',
          last: iso(ordered.at(-1)!),
          outcome,
          reason,
          schedule: name,
        },
      ],
    ]);
  }
  /**
   * Tell which times history already accounts for. A time that ran never runs again. A missed or
   * skipped time counts only for the definition that recorded it, because an edit starts afresh.
   * A run has an entry for each Node and task, and one with another outcome is enough. Work
   * that was dropped before it sent an action ends like a task that never started.
   */
  function recorded({ from, name, recipe }: Cursor) {
    const ran = new Set<number>();
    const spans: [first: number, last: number][] = [];
    for (const [index, e] of runs.entries(recipe).entries()) {
      if (e.kind === 'schedule' && e.schedule === name) {
        if (index >= from) {
          spans.push([Date.parse(e.first), Date.parse(e.last)]);
        }
      } else if (e.kind === 'run' && e.trigger.kind === 'schedule' && e.trigger.name === name) {
        if (index >= from || (e.outcome !== 'missed' && e.outcome !== 'skipped')) {
          ran.add(Date.parse(e.trigger.due));
        }
      }
    }
    return (due: number) =>
      ran.has(due) || spans.some(([first, last]) => first <= due && due <= last);
  }
  function undecided(c: Cursor, times: number[]) {
    if (!times.length) {
      return times;
    }
    const known = recorded(c);
    return times.filter((due) => !known(due));
  }

  function settle(key: string, due: number) {
    const c = cursors.get(key);
    if (c?.waiting === due) {
      c.waiting = null;
      save();
    }
  }
  async function start(key: string, due: number) {
    const waits = () => !lifetime.closed && cursors.get(key)?.waiting === due;
    const c = cursors.get(key);
    if (!c || !waits()) {
      return;
    }
    const targets = await listTargets(workspace, c.recipe, c.name).catch(() => null);
    // Check again after the read. An edit in the meantime drops this run.
    await tick();
    if (!waits() || !targets || invalid || broken.has(c.recipe)) {
      return;
    }
    if (!undecided(c, [due]).length) {
      // The Hub stopped after it saved this run and before it saved that the run no longer waits.
      settle(key, due);
      return;
    }
    running.add(key);
    try {
      const run = work.accept({
        calls: c.calls,
        recipe: c.recipe,
        schedule: c.definition,
        targets,
        trigger: { due: iso(due), kind: 'schedule', name: c.name },
      });
      settle(key, due);
      await run.carryOut();
    } finally {
      running.delete(key);
    }
  }
  async function startGuarded(key: string, due: number) {
    try {
      await start(key, due);
      failing = false;
    } catch {
      if (!lifetime.closed && !failing) {
        failing = true;
        warn('Cannot save a scheduled run. Check Hub storage.');
      }
    } finally {
      queued.delete(turnOf(key, due));
      resting.add(turnOf(key, due));
    }
  }

  async function check() {
    let configured: Schedules;
    try {
      configured = await readSchedules(workspace);
    } catch {
      if (!invalid) {
        warn(
          'Cannot read schedules. Check fleet.json. No scheduled task starts until it is valid.',
        );
      }
      invalid = true;
      return;
    }
    if (lifetime.closed) {
      return;
    }
    const before = structuredClone([...cursors]);
    try {
      if (advance(configured, clock.now())) {
        save();
      }
    } catch (error) {
      // Decide these times again at the next check.
      cursors.clear();
      for (const [key, c] of before) {
        cursors.set(key, c);
      }
      throw error;
    }
    invalid = false;
    queueWaiting();
  }
  function queueWaiting() {
    const waiting = [...cursors].flatMap(([key, { waiting: due }]) => {
      const turn = due === null ? '' : turnOf(key, due);
      return due === null || queued.has(turn) || resting.has(turn) ? [] : [{ due, key }];
    });
    for (const { due, key } of waiting.toSorted((a, b) => a.due - b.due)) {
      queued.add(turnOf(key, due));
      slot.wait(async () => startGuarded(key, due));
    }
  }
  /** Decide the times of one schedule up to now. Returns whether its state changed. */
  function decide(key: string, c: Cursor, next: ConfiguredSchedule | undefined, now: number) {
    let changed = false;
    const { through } = c;
    // After a clock correction, a time can come round again. It is never decided twice.
    c.through = Math.min(through, now);
    if (c.waiting !== null && c.waiting > now + aheadBy) {
      note(c, 'missed', [c.waiting], 'The Hub’s clock was ahead when this time came.');
      c.waiting = null;
      changed = true;
    }
    const times = undecided(
      c,
      passed(c, now).filter((due) => due !== c.waiting),
    );
    if (!next || definitionOf(next) !== c.definition) {
      const waited = c.waiting === null ? [] : [c.waiting];
      const reason = 'The schedule changed before it started.';
      note(c, 'skipped', [...waited, ...times], reason);
      work.revoke(c.recipe, c.name, 'The schedule changed before it finished.');
      cursors.delete(key);
      return true;
    }
    work.withdrawUnnamed(c.recipe, next);
    if (c.waiting !== null || running.has(key)) {
      note(c, 'skipped', times, 'The previous run of this schedule had not finished.');
    } else if (times.length) {
      const latest = times.at(-1)!;
      if (latest > c.since || latest >= now - aheadBy) {
        c.waiting = times.pop()!;
      }
      note(c, 'missed', times, 'The Hub could not run it in time.');
    }
    changed ||= through > now || passed(c, now).length > 0;
    c.through = now;
    return changed;
  }
  function advance({ invalid: unusable, schedules }: Schedules, now: number) {
    broken = unusable;
    const wanted = new Map(schedules.map((s) => [keyOf(s), s]));
    let changed = false;
    for (const [key, c] of cursors) {
      if (broken.has(c.recipe)) {
        // Nothing is decided until the repair, which can bring the schedule back unchanged.
        continue;
      }
      const before = structuredClone(c);
      try {
        changed = decide(key, c, wanted.get(key), now) || changed;
      } catch (error) {
        // Decide these times again at the next check. Other recipes go on.
        cursors.set(key, before);
        work.trouble(c.recipe, error);
      }
    }
    for (const [key, s] of wanted) {
      if (!cursors.has(key) && !broken.has(s.recipe)) {
        const { calls, name, recipe, timing } = s;
        const definition = definitionOf(s);
        let from: number;
        try {
          from = runs.entries(recipe).length;
        } catch (error) {
          work.trouble(recipe, error);
          continue;
        }
        cursors.set(key, {
          calls,
          definition,
          from,
          name,
          recipe,
          since: now,
          through: now,
          timing,
          waiting: null,
        });
        changed = true;
      }
    }
    return changed;
  }
  /** Compare the clock with the workspace. Concurrent calls share one check. */
  async function tick() {
    ticking ??= (async () => {
      try {
        await check();
      } finally {
        ticking = undefined;
      }
    })();
    return ticking;
  }

  /** The periodic check. It gives a waiting time that could not start another turn. */
  async function retry() {
    // Clear first, so that one check queues the older times together with the new ones, in order.
    resting.clear();
    await tick();
    if (!invalid && !lifetime.closed) {
      queueWaiting();
    }
  }
  async function guarded() {
    try {
      await retry();
    } catch {
      if (!lifetime.closed) {
        warn('Cannot save schedule state. Check Hub storage.');
      }
    }
  }
  const timer = setInterval(() => void guarded(), clock.everyMs);
  return { check: retry, stop: () => clearInterval(timer), tick };
}
