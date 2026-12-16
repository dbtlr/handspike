// The migrations of the desired state the Agent keeps for drift, `kept/kept.db` (ADR-0032), in
// order. They run through `migrate` of `@handspike/service/migrations.js`, as the state-shift log's
// do (`./migrations.ts`). A store at a later version than these is moved aside and started empty,
// as one the Agent cannot read is (`./kept.ts`).
//
// A migration is never edited once released: a change to the schema is a new migration with the
// next number.

import { instant, optionalInstant } from '@handspike/service/migrations.js';
import type { Migration } from '@handspike/service/migrations.js';

export const keptMigrations: readonly Migration[] = [
  {
    name: 'The kept desired state and its drift outcome',
    number: 1,
    // One row per thing, by the operation id that names it (ADR-0031): the formula and version
    // that reached it, and its recorded form as canonical JSON, or NULL for a marker, whose
    // `unchecked` says why the thing cannot be checked. `kept_at` is when the Agent kept the row,
    // which a later operation on the thing replaces. `outcome`, `detail`, and `since` are the
    // thing's last re-check when it did not hold, and when the Agent first saw that outcome; all
    // three are NULL when it holds or was never re-checked.
    sql: `
      CREATE TABLE kept_thing (
        thing TEXT NOT NULL PRIMARY KEY CHECK (length(thing) BETWEEN 1 AND 1024),
        formula TEXT NOT NULL CHECK (length(formula) > 0),
        formula_version INTEGER NOT NULL CHECK (formula_version >= 1),
        recorded TEXT CHECK (recorded IS NULL OR json_valid(recorded)),
        unchecked TEXT CHECK (unchecked IS NULL OR length(unchecked) > 0),
        ${instant('kept_at')},
        outcome TEXT CHECK (outcome IS NULL OR outcome IN ('drifted', 'unrecognized', 'unchecked')),
        detail TEXT,
        ${optionalInstant('since')},
        CHECK ((recorded IS NULL) = (unchecked IS NOT NULL)),
        CHECK ((outcome IS NULL) = (detail IS NULL) AND (outcome IS NULL) = (since IS NULL))
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    name: 'When a kept thing was found to have a retired formula',
    number: 2,
    // `formula_retired_at` is when the Agent first found that handspike retired the formula that
    // reached the thing (ADR-0032), or NULL while it has not. A thing with one is no longer checked
    // and keeps what was kept for it; a later operation on the thing replaces the row and clears it.
    sql: `ALTER TABLE kept_thing ADD COLUMN ${optionalInstant('formula_retired_at')};`,
  },
  {
    name: 'Last scheduled package checks',
    number: 3,
    sql: `CREATE TABLE package_sudo (thing TEXT NOT NULL PRIMARY KEY) STRICT, WITHOUT ROWID;
    CREATE TABLE package_check (
      purpose TEXT NOT NULL PRIMARY KEY CHECK (purpose IN ('availability','upgrades')),
      ${instant('checked_at')}
    ) STRICT, WITHOUT ROWID;`,
  },
];

/** The number of the newest migration of the kept desired state this Agent knows. */
export const latestKeptMigration = keptMigrations.length;
