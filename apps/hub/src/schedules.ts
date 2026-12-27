import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Unstarted } from '@handspike/api/tasks.js';
import { z } from 'zod';

import { dueTimes } from './due.js';
import { readSchedules, resolveFleet, taskCall } from './fleet.js';
import type { ConfiguredSchedule, Workspace } from './fleet.js';
import { runTasks } from './runs.js';
import type { RunContext } from './runs.js';
import type { WorkSlot } from './slot.js';

const time = z.number().int();
const cursor = z.strictObject({
  calls: z.array(taskCall),
  definition: z.string(),
  /** How many history entries came before this definition. */
  from: z.number().int(),
  name: z.string(),
  recipe: z.string(),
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
const lateAfter = 2 * minute;
const lookBack = 31 * 24 * 60 * minute;
export type Clock = { everyMs: number; now: () => number };

const keyOf = ({ name, recipe }: { name: string; recipe: string }) => `${recipe}/${name}`;
const define = ({ calls, timing }: ConfiguredSchedule) => JSON.stringify([timing, calls]);

const iso = (ms: number) => new Date(ms).toISOString();
const passed = (c: Cursor, now: number) =>
  dueTimes(c.timing, Math.max(c.through, now - lookBack), now);

/** Decide which due times run, wait, are skipped or were missed. A missed time never runs. */
export function scheduler({
  clock,
  context,
  slot,
  warn,
  workspace,
}: {
  clock: Clock;
  context: RunContext;
  slot: WorkSlot;
  warn: (message: string) => void;
  workspace: Workspace;
}) {
  const { dir, lifetime, runs } = context;
  const path = join(dir, 'schedules.json');
  const saved = existsSync(path) ? stored.parse(JSON.parse(readFileSync(path, 'utf8'))) : [];
  const cursors = new Map(saved.map((c) => [keyOf(c), c]));
  const running = new Set<string>();
  const unsaved = new Map<string, number>();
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
        ran.add(Date.parse(e.trigger.due));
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

  function recordStoppedTime() {
    const now = clock.now();
    for (const c of cursors.values()) {
      // A run saves its entries before its cursor. A crash between the two is not a miss.
      const waited = c.waiting === null ? [] : [c.waiting];
      const times = [...new Set([...waited, ...passed(c, now)])];
      const reason = 'The Hub was stopped or had no valid workspace.';
      // One entry covers a span. Keep a waiting time still ahead of the clock out of it.
      for (const part of [times.filter((due) => due <= now), times.filter((due) => due > now)]) {
        note(c, 'missed', undecided(c, part), reason);
      }
      c.waiting = null;
      c.through = now;
    }
    if (cursors.size) {
      save();
    }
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
    const fleet = await resolveFleet(workspace, c.recipe).catch(() => null);
    // Check again after the build. An edit in the meantime drops this run.
    await tick();
    if (!waits()) {
      return;
    }
    if (!fleet || invalid) {
      note(c, 'missed', [due], 'The workspace was invalid when this run could start.');
      settle(key, due);
      return;
    }
    running.add(key);
    try {
      await runTasks(context, {
        calls: c.calls,
        fleet,
        onSaved: () => settle(key, due),
        preview: false,
        recipe: c.recipe,
        trigger: { due: iso(due), kind: 'schedule', name: c.name },
      });
    } finally {
      running.delete(key);
    }
  }
  async function startGuarded(key: string, due: number) {
    try {
      await start(key, due);
    } catch {
      if (!lifetime.closed) {
        warn('Cannot save a scheduled run. Check Hub storage.');
        unsaved.set(key, due);
      }
    }
  }
  // Storage may work again. Until this succeeds, the time stays on disk as waiting.
  function recordUnsaved() {
    for (const [key, due] of unsaved) {
      const c = cursors.get(key);
      if (c?.waiting === due) {
        note(c, 'missed', [due], 'The Hub could not save this run.');
        settle(key, due);
      }
      unsaved.delete(key);
    }
  }

  /** Record the times that came too late, and return the ones that can still run. */
  function recordLate(c: Cursor, now: number) {
    // After a clock correction, a time can come round again. It is never decided twice.
    c.through = Math.min(c.through, now);
    const times = undecided(
      c,
      passed(c, now).filter((due) => due !== c.waiting),
    );
    const late = times.filter((due) => now - due > lateAfter);
    note(
      c,
      'missed',
      late,
      invalid
        ? 'The workspace was invalid at this time.'
        : 'The Hub noticed this time too late. Its machine may have been asleep.',
    );
    return times.slice(late.length);
  }

  async function check() {
    let configured: ConfiguredSchedule[];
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
    recordUnsaved();
    const before = structuredClone([...cursors]);
    const queue: { due: number; key: string }[] = [];
    try {
      if (advance(configured, clock.now(), queue)) {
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
    for (const { due, key } of queue.toSorted((a, b) => a.due - b.due)) {
      slot.wait(async () => startGuarded(key, due));
    }
  }
  function advance(
    configured: ConfiguredSchedule[],
    now: number,
    queue: { due: number; key: string }[],
  ) {
    const wanted = new Map(configured.map((s) => [keyOf(s), s]));
    let changed = false;
    for (const [key, c] of cursors) {
      const next = wanted.get(key);
      const { through } = c;
      const times = recordLate(c, now);
      if (!next || define(next) !== c.definition) {
        const waited = c.waiting === null ? [] : [c.waiting];
        note(c, 'skipped', [...waited, ...times], 'The schedule changed before it started.');
        cursors.delete(key);
        changed = true;
        continue;
      }
      for (const due of times) {
        if (c.waiting !== null || running.has(key)) {
          note(c, 'skipped', [due], 'The previous run of this schedule had not finished.');
        } else {
          c.waiting = due;
          queue.push({ due, key });
        }
      }
      changed ||= through > now || passed(c, now).length > 0;
      c.through = now;
    }
    for (const [key, s] of wanted) {
      if (!cursors.has(key)) {
        const { calls, name, recipe, timing } = s;
        const definition = define(s);
        const from = runs.entries(recipe).length;
        cursors.set(key, {
          calls,
          definition,
          from,
          name,
          recipe,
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

  recordStoppedTime();
  async function guarded() {
    try {
      await tick();
    } catch {
      if (!lifetime.closed) {
        warn('Cannot save schedule state. Check Hub storage.');
      }
    }
  }
  const timer = setInterval(() => void guarded(), clock.everyMs);
  return { stop: () => clearInterval(timer), tick };
}
