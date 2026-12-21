import type { Database } from 'bun:sqlite';
import { closeSync, existsSync, mkdirSync, openSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import type { DriftOutcome } from '@handspike/api/drift.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { Kept, KeptThing } from '@handspike/engine/formula/drift.js';
import { otherFileThing } from '@handspike/engine/formulas/files.js';
import { syncFolder } from '@handspike/service/durable.js';
import { assertInstant, migrate, userVersion } from '@handspike/service/migrations.js';

import { occupied } from './file-system.js';
import type { AgentStatePaths } from './folder.js';
import { latestKeptMigration, keptMigrations } from './kept-migrations.js';
import { closeSidecars, connect, primaryCorruptionCode } from './log.js';

// The desired state the Agent keeps for drift: for each thing, the latest an operation
// reached, and how it fared when last checked again. It lives in its own folder, `kept/`, apart
// from the state-shift log, because the log moves aside on a conflict, a newer version, or a file
// the Agent cannot read, and what the Node was brought to does not change with the log.
//
// A store this version cannot read, or one a later version wrote, is moved aside, whole, into
// `moved-aside/kept-<time>/`, and the Agent starts with nothing kept, saying so in a warning: what
// it lost is found again as later operations reach each thing. Its connections sync as the log's
// do (`./log.ts`), so a row `apply` wrote has reached the disk when it returns.

/** A thing's last re-check that did not hold. */
export type KeptDrift = {
  readonly outcome: DriftOutcome;
  readonly detail: string;
  /** When the Agent first saw the thing with this outcome, by its own clock. */
  readonly since: string;
};

/** One thing the store keeps, with when it was kept and its last re-check that did not hold. */
export type KeptRow = KeptThing & {
  readonly keptAt: string;
  /** Absent when the thing held at its last re-check, or was never re-checked. */
  readonly drift?: KeptDrift;
  /**
   * When the Agent first found that handspike retired the formula that reached the thing, by its
   * own clock. A thing with one is no longer checked. Absent while its formula is not retired.
   */
  readonly formulaRetiredAt?: string;
};

/** The open store of the kept desired state. */
export type KeptStore = {
  readonly packageNeeds: () => string[];
  readonly packageSudo: (thing: string, required: boolean) => void;
  readonly checkedAt: (purpose: 'availability' | 'upgrades') => string | undefined;
  readonly checked: (purpose: 'availability' | 'upgrades', at: string) => void;
  /**
   * Applies what a completed operation on `thing` keeps, at `at`: `record` replaces the thing's
   * row and clears its outcome, `refused` replaces it with a marker naming the reason, `retire`
   * forgets it, and `none` leaves it as it was. A `move` names its own things: the row kept for
   * `from` becomes the row of `to`, with the new recorded form and its outcome, detail and since
   * as they were, and `thing`, the move's own id, is kept for nothing.
   */
  readonly apply: (thing: string, kept: Kept, at: string) => void;
  /** Every thing kept, ordered by `thing`. */
  readonly all: () => readonly KeptRow[];
  /**
   * Replaces the recorded form of `thing` with a marker giving `reason`, when the row is still the
   * one kept at `keptAt`. The marker stays until a later operation on the thing replaces it.
   */
  readonly toMarker: (thing: string, keptAt: string, reason: string) => void;
  /**
   * Records how `thing` fared when checked again, or that it held when `drift` is undefined, when
   * the row is still the one kept at `keptAt`: a row kept again since is left alone.
   */
  readonly setOutcome: (thing: string, keptAt: string, drift: KeptDrift | undefined) => void;
  /**
   * Records that handspike retired the formula that reached `thing`, found at `at`, when the row is
   * still the one kept at `keptAt` and is not already marked: what was kept stays, and its outcome
   * is cleared, since the thing is no longer checked. A later operation on the thing replaces it.
   */
  readonly markFormulaRetired: (thing: string, keptAt: string, at: string) => void;
  readonly close: () => void;
};

export type OpenKeptStoreOptions = {
  readonly paths: AgentStatePaths;
  /** The instant of the open, which names the folder a store moved aside goes to. */
  readonly now: string;
  readonly platform: NodeJS.Platform;
  readonly warn: (message: string) => void;
};

type Row = {
  thing: string;
  formula: string;
  formula_version: number;
  recorded: string | null;
  unchecked: string | null;
  kept_at: string;
  outcome: DriftOutcome | null;
  detail: string | null;
  since: string | null;
  formula_retired_at: string | null;
};

// What `inspect` found in `kept/`: the store open and migrated, or why it cannot be read.
type Inspection =
  | { readonly kind: 'open'; readonly database: Database }
  | { readonly kind: 'move'; readonly cause: string };

// Makes `kept/` and an empty database in it, when either is missing.
function makeStore(paths: AgentStatePaths, platform: NodeJS.Platform): void {
  if (!occupied(paths.keptFolder)) {
    mkdirSync(paths.keptFolder, { mode: 0o700 });
    syncFolder(paths.folder, platform);
  }
  if (!occupied(paths.kept)) {
    closeSync(openSync(paths.kept, 'wx', 0o600));
    syncFolder(paths.keptFolder, platform);
  }
}

// Opens and migrates the store, or says why it cannot be read.
function inspect(paths: AgentStatePaths): Inspection {
  closeSidecars(paths.kept);
  let database: Database | undefined;
  try {
    database = connect(paths.kept);
    const found = userVersion(database);
    if (found > latestKeptMigration) {
      database.close();
      return { cause: `a later version wrote it, at version ${found}`, kind: 'move' };
    }
    const check = database.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
    if (check.length !== 1 || check[0]?.quick_check !== 'ok') {
      database.close();
      return { cause: 'SQLITE_CORRUPT', kind: 'move' };
    }
    database.run('PRAGMA journal_mode = WAL');
    migrate(database, keptMigrations);
    return { database, kind: 'open' };
  } catch (error) {
    database?.close();
    const code = primaryCorruptionCode(error);
    if (code !== undefined) {
      return { cause: code, kind: 'move' };
    }
    throw error;
  }
}

// Moves `kept/` into `moved-aside/kept-<now>/`, or `kept-<now>-<n>/` when that is taken, and gives
// where it went.
function moveAside(paths: AgentStatePaths, now: string, platform: NodeJS.Platform): string {
  const base = `kept-${now.replaceAll(':', '-')}`;
  let destination = join(paths.movedAside, base);
  for (let count = 2; existsSync(destination); count += 1) {
    destination = join(paths.movedAside, `${base}-${count}`);
  }
  renameSync(paths.keptFolder, destination);
  syncFolder(paths.movedAside, platform);
  syncFolder(paths.folder, platform);
  return destination;
}

/**
 * Opens the kept desired state in `paths.keptFolder`, making it when it is missing. A store the
 * Agent cannot read, or one at a later version than it knows, is moved aside and started empty,
 * with one warning naming where it went.
 */
export function openKeptStore({ now, paths, platform, warn }: OpenKeptStoreOptions): KeptStore {
  assertInstant('now', now);
  makeStore(paths, platform);
  let found = inspect(paths);
  if (found.kind === 'move') {
    const destination = moveAside(paths, now, platform);
    warn(
      `The Agent could not read the desired state it keeps for drift (${found.cause}), so it moved it to ${destination} and keeps nothing until operations reach each thing again.`,
    );
    makeStore(paths, platform);
    found = inspect(paths);
    if (found.kind === 'move') {
      throw new Error(
        `The Agent made a new store of the desired state it keeps in ${paths.keptFolder} and could not open it (${found.cause}).`,
      );
    }
  }
  return openedStore(found.database);
}

function readRow(row: Row): KeptRow {
  return {
    formula: row.formula,
    formulaVersion: row.formula_version,
    keptAt: row.kept_at,
    recorded: row.recorded === null ? null : (JSON.parse(row.recorded) as unknown),
    thing: row.thing,
    ...(row.unchecked === null ? {} : { unchecked: row.unchecked }),
    ...(row.outcome === null || row.detail === null || row.since === null
      ? {}
      : { drift: { detail: row.detail, outcome: row.outcome, since: row.since } }),
    ...(row.formula_retired_at === null ? {} : { formulaRetiredAt: row.formula_retired_at }),
  };
}

function openedStore(database: Database): KeptStore {
  const replace = database.query<
    never,
    [string, string, number, string | null, string | null, string]
  >(
    'INSERT OR REPLACE INTO kept_thing (thing, formula, formula_version, recorded, unchecked, kept_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const remove = database.query<never, [string]>('DELETE FROM kept_thing WHERE thing = ?');
  const rekey = database.query<never, [string, string, number, string, string, string]>(
    'UPDATE kept_thing SET thing = ?, formula = ?, formula_version = ?, recorded = ?, unchecked = NULL, kept_at = ? WHERE thing = ?',
  );
  const select = database.query<Row, []>(
    'SELECT thing, formula, formula_version, recorded, unchecked, kept_at, outcome, detail, since, formula_retired_at FROM kept_thing ORDER BY thing',
  );
  const mark = database.query<never, [string, string, string]>(
    'UPDATE kept_thing SET recorded = NULL, unchecked = ? WHERE thing = ? AND kept_at = ?',
  );
  const outcome = database.query<
    never,
    [string | null, string | null, string | null, string, string]
  >('UPDATE kept_thing SET outcome = ?, detail = ?, since = ? WHERE thing = ? AND kept_at = ?');
  const retire = database.query<never, [string, string, string]>(
    'UPDATE kept_thing SET formula_retired_at = ?, outcome = NULL, detail = NULL, since = NULL WHERE thing = ? AND kept_at = ? AND formula_retired_at IS NULL',
  );
  const checkedAt = database.query<{ checked_at: string }, [string]>(
    'SELECT checked_at FROM package_check WHERE purpose=?',
  );
  const checked = database.query<never, [string, string]>(
    'INSERT OR REPLACE INTO package_check VALUES (?, ?)',
  );
  const listNeeds = database.query<{ thing: string }, []>(
    'SELECT thing FROM package_sudo ORDER BY thing',
  );
  const need = database.query<never, [string]>('INSERT OR IGNORE INTO package_sudo VALUES (?)');
  const release = database.query<never, [string]>('DELETE FROM package_sudo WHERE thing=?');
  const statements = [
    listNeeds,
    need,
    release,
    checkedAt,
    checked,
    replace,
    remove,
    rekey,
    select,
    mark,
    outcome,
    retire,
  ];
  let closed = false;

  // A conversion must not leave the previous kind checked if the Agent stops mid-write.
  const apply = database.transaction((thing: string, kept: Kept, at: string) => {
    assertInstant('at', at);
    if (kept.kind !== 'none') {
      const previous = otherFileThing(thing);
      if (previous !== undefined) {
        remove.run(previous);
      }
    }
    switch (kept.kind) {
      case 'record': {
        replace.run(
          thing,
          kept.formula,
          kept.formulaVersion,
          canonicalJson(kept.recorded, 'recorded'),
          null,
          at,
        );
        return;
      }
      case 'refused': {
        replace.run(thing, kept.formula, kept.formulaVersion, null, kept.reason, at);
        return;
      }
      case 'retire': {
        remove.run(thing);
        return;
      }
      case 'move': {
        // The new name had no check of its own when the move was planned.
        remove.run(kept.to);
        rekey.run(
          kept.to,
          kept.formula,
          kept.formulaVersion,
          canonicalJson(kept.recorded, 'recorded'),
          at,
          kept.from,
        );
        return;
      }
      case 'none': {
        return;
      }
    }
  });
  return {
    all: () => select.all().map(readRow),
    apply,
    checked: (purpose, at) => {
      checked.run(purpose, at);
    },
    checkedAt: (purpose) => checkedAt.get(purpose)?.checked_at,
    close: () => {
      if (!closed) {
        closed = true;
        for (const statement of statements) {
          statement.finalize();
        }
        database.close();
      }
    },
    markFormulaRetired: (thing, keptAt, at) => {
      assertInstant('at', at);
      retire.run(at, thing, keptAt);
    },
    packageNeeds: () => listNeeds.all().map((row) => row.thing),
    packageSudo: (thing, required) => {
      (required ? need : release).run(thing);
    },
    setOutcome: (thing, keptAt, drift) => {
      if (drift !== undefined) {
        assertInstant('since', drift.since);
      }
      outcome.run(
        drift?.outcome ?? null,
        drift?.detail ?? null,
        drift?.since ?? null,
        thing,
        keptAt,
      );
    },
    toMarker: (thing, keptAt, reason) => {
      mark.run(reason, thing, keptAt);
    },
  };
}
