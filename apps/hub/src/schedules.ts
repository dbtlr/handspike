import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Unstarted } from '@handspike/api/tasks.js';
import { z } from 'zod';

import { dueTimes } from './due.js';
import { readSchedules, resolveFleet } from './fleet.js';
import type { ConfiguredSchedule, Workspace } from './fleet.js';
import { runTasks } from './runs.js';
import type { RunContext } from './runs.js';
import type { WorkSlot } from './slot.js';

const time = z.number().int();
const cursor = z.strictObject({
  definition: z.string(),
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
    { name, recipe }: Cursor,
    outcome: Unstarted['outcome'],
    times: number[],
    reason: string,
  ) {
    if (!times.length) {
      return;
    }
    const first = iso(times[0]!);
    runs.save(recipe, `schedule/${name}/${first}`, {
      at: iso(clock.now()),
      count: times.length,
      first,
      kind: 'schedule',
      last: iso(times.at(-1)!),
      outcome,
      reason,
      schedule: name,
    });
  }
  // A run saves its entries before its cursor. A crash between the two is not a miss.
  const began = ({ name, recipe, waiting }: Cursor) =>
    runs
      .entries(recipe)
      .some(
        (e) =>
          e.kind === 'run' &&
          e.trigger.kind === 'schedule' &&
          e.trigger.name === name &&
          Date.parse(e.trigger.due) === waiting,
      );

  function recordStoppedTime() {
    const now = clock.now();
    for (const c of cursors.values()) {
      const waited = c.waiting !== null && !began(c) ? [c.waiting] : [];
      note(c, 'missed', [...waited, ...passed(c, now)], 'The Hub was stopped.');
      c.waiting = null;
      c.through = Math.max(c.through, now);
    }
    if (cursors.size) {
      save();
    }
  }

  async function start(key: string, due: number) {
    // An edit since the last tick can drop this run.
    await tick();
    const c = cursors.get(key);
    if (lifetime.closed || c?.waiting !== due) {
      return;
    }
    const settle = () => {
      c.waiting = null;
      save();
    };
    const [schedules, fleet] = await Promise.all([
      readSchedules(workspace).catch(() => []),
      resolveFleet(workspace, c.recipe).catch(() => null),
    ]);
    const configured = schedules.find((s) => keyOf(s) === key && define(s) === c.definition);
    if (!fleet || !configured) {
      note(c, 'missed', [due], 'The workspace was invalid when this run could start.');
      settle();
      return;
    }
    running.add(key);
    try {
      await runTasks(context, {
        calls: configured.calls,
        fleet,
        onSaved: settle,
        preview: false,
        recipe: c.recipe,
        trigger: { due: iso(due), kind: 'schedule', name: c.name },
      });
    } finally {
      running.delete(key);
    }
  }

  function advance(c: Cursor, now: number, queue: { due: number; key: string }[]) {
    const key = keyOf(c);
    const times = passed(c, now);
    const late = times.filter((due) => now - due > lateAfter);
    note(
      c,
      'missed',
      late,
      invalid
        ? 'The workspace was invalid at this time.'
        : 'The Hub noticed this time too late. Its machine may have been asleep.',
    );
    for (const due of times.slice(late.length)) {
      if (c.waiting !== null || running.has(key)) {
        note(c, 'skipped', [due], 'The previous run of this schedule had not finished.');
      } else {
        c.waiting = due;
        queue.push({ due, key });
      }
    }
    c.through = Math.max(c.through, now);
    return times.length > 0;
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
    const now = clock.now();
    const queue: { due: number; key: string }[] = [];
    const wanted = new Map(configured.map((s) => [keyOf(s), s]));
    let changed = false;
    for (const [key, c] of cursors) {
      const next = wanted.get(key);
      if (next && define(next) === c.definition) {
        changed = advance(c, now, queue) || changed;
      } else {
        const waited = c.waiting === null ? [] : [c.waiting];
        note(
          c,
          'skipped',
          [...waited, ...passed(c, now)],
          'The schedule changed before it started.',
        );
        cursors.delete(key);
        changed = true;
      }
    }
    for (const [key, s] of wanted) {
      if (!cursors.has(key)) {
        const { name, recipe, timing } = s;
        cursors.set(key, {
          definition: define(s),
          name,
          recipe,
          through: now,
          timing,
          waiting: null,
        });
        changed = true;
      }
    }
    invalid = false;
    if (changed) {
      save();
    }
    for (const { due, key } of queue.toSorted((a, b) => a.due - b.due)) {
      slot.wait(async () => start(key, due));
    }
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
