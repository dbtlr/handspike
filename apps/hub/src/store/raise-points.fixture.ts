import type { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { dirname } from 'node:path';

// Test support: the points between the transactions of `recordRaising`, where a Hub can die, its disk
// can fill, and another process can copy or change the database.

/** The write transaction of `recordRaising` that follows each point, counted from its first. */
export const raisePoints = {
  'before the raise': 2,
  'between the raise and its file write': 3,
  'between the raise and the record': 4,
  // oxlint-disable-next-line eslint/sort-keys -- in the order they pass.
  'between the record and its file write': 5,
} as const;

export type RaisePoint = keyof typeof raisePoints;

export const isRaisePoint = (name: string): name is RaisePoint => Object.hasOwn(raisePoints, name);

export const raisePointNames = Object.keys(raisePoints).filter(isRaisePoint);

/**
 * Runs `act` when the next `recordRaising` on `database` reaches `point`, holding no lock, and
 * `after` once the transaction that follows has ended.
 */
export function atRaisePoint(
  database: Database,
  point: RaisePoint,
  act: () => void,
  after: () => void = () => {},
): void {
  const original = database.transaction.bind(database);
  let begun = 0;
  const hooked = (work: (...args: unknown[]) => unknown) => {
    const transaction = original(work);
    return Object.assign((...args: unknown[]) => transaction(...args), {
      deferred: transaction.deferred,
      exclusive: transaction.exclusive,
      immediate: (...args: unknown[]) => {
        begun += database.inTransaction ? 0 : 1;
        if (database.inTransaction || begun !== raisePoints[point]) {
          return transaction.immediate(...args);
        }
        act();
        try {
          return transaction.immediate(...args);
        } finally {
          after();
        }
      },
    });
  };
  Object.defineProperty(database, 'transaction', { configurable: true, value: hooked });
}

const writesFile = (point: RaisePoint): boolean => point.endsWith('its file write');

/**
 * Makes the write that follows `point` in the next `recordRaising` on `database` fail, as a full disk
 * would, with what the failure says; the write after it succeeds again.
 */
export function failAfterRaisePoint(database: Database, point: RaisePoint): string {
  const folder = dirname(database.filename);
  const file = writesFile(point);
  atRaisePoint(
    database,
    point,
    () => {
      if (file) {
        chmodSync(folder, 0o500);
      } else {
        database.run(`CREATE TEMP TRIGGER disk_full BEFORE UPDATE ON store_state
          BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`);
      }
    },
    () => {
      chmodSync(folder, 0o700);
      database.run('DROP TRIGGER IF EXISTS disk_full');
    },
  );
  return file ? 'EACCES' : 'the disk is full';
}
