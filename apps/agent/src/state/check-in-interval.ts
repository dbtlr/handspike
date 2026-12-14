import { checkInIntervalSchema } from '@handspike/api/report.js';
import { removeFileDurably, writeFileDurably } from '@handspike/service/durable.js';
import { z } from 'zod';

import { readStateJson } from './file-system.js';

// The check-in interval the Hub last gave the Agent (ADR-0043): `check-in-interval.json` in the
// state folder, beside the capture scope. It holds the interval in seconds:
//
//   { "seconds": <whole number> }
//
// A reader ignores any other key and a write writes this one alone. A file that cannot be read or
// does not hold an interval `checkInIntervalSchema` accepts counts as an interval never given, with
// a warning, and the next write or drop replaces it. It never stops the Agent. Every write and drop
// goes through `writeFileDurably` or `removeFileDurably`, under the state folder's lock.

const keptIntervalSchema = z.object({ seconds: checkInIntervalSchema });

/** What `readCheckInInterval` found: the interval kept, if any, and a warning for a file it could not use. */
export type HeldCheckInInterval = {
  readonly seconds?: number;
  readonly warning?: string;
};

/**
 * Reads the kept check-in interval. A missing file is an interval never given and carries no
 * warning; a file that is unreadable, not JSON, or not an interval is the same with a warning
 * naming it.
 */
export function readCheckInInterval(path: string): HeldCheckInInterval {
  const read = readStateJson(path);
  if (read.kind === 'missing') {
    return {};
  }
  if (read.kind === 'unusable') {
    return unusable(path, read.reason);
  }
  const kept = keptIntervalSchema.safeParse(read.value);
  return kept.success
    ? { seconds: kept.data.seconds }
    : unusable(path, 'it is not a check-in interval');
}

function unusable(path: string, reason: string): HeldCheckInInterval {
  return {
    warning: `The Agent cannot use its check-in interval file ${path}, so it checks in as if it was never given one: ${reason}.`,
  };
}

/** Writes `seconds` whole, replacing the file. Throws when the write fails. */
export function writeCheckInInterval(
  path: string,
  seconds: number,
  platform: NodeJS.Platform,
): void {
  writeFileDurably(path, JSON.stringify({ seconds }), platform);
}

/** Removes the kept interval, if any. Throws when the removal fails. */
export function dropCheckInInterval(path: string, platform: NodeJS.Platform): void {
  removeFileDurably(path, platform);
}

/** The check-in interval the Agent runs at while it runs. */
export type CheckInIntervalHolder = {
  /** The interval the Agent runs at, in seconds: the one kept, else its service command's. */
  readonly current: () => number;
  /**
   * Takes the interval an answer names: keeps a number, and drops the one kept on `null`, which
   * returns the Agent to its service command's interval. Gives the interval the Agent runs at from
   * then on. A failed write or drop is a warning; the interval is run at all the same.
   */
  readonly adopt: (interval: number | null) => number;
};

/**
 * Loads the interval kept at `path`, warning when the file cannot be used, and holds it. Without
 * one, the Agent runs at `optionSeconds`, the interval of its service command's
 * `--check-in-interval`.
 */
export function holdCheckInInterval({
  optionSeconds,
  path,
  platform,
  warn,
}: {
  readonly optionSeconds: number;
  readonly path: string;
  readonly platform: NodeJS.Platform;
  readonly warn: (message: string) => void;
}): CheckInIntervalHolder {
  const loaded = readCheckInInterval(path);
  if (loaded.warning !== undefined) {
    warn(loaded.warning);
  }
  let kept = loaded.seconds;
  // Whether a file that holds no interval the Agent runs at may still be there, for `null` to drop:
  // one it could not use, or one a drop failed to remove.
  let staleFile = loaded.warning !== undefined;
  const current = (): number => kept ?? optionSeconds;
  const keep = (seconds: number): void => {
    if (kept === seconds) {
      return;
    }
    kept = seconds;
    try {
      writeCheckInInterval(path, seconds, platform);
      staleFile = false;
    } catch (error) {
      warn(
        `The Agent could not keep its check-in interval in ${path}, so it runs at it until it stops: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const drop = (): void => {
    if (kept === undefined && !staleFile) {
      return;
    }
    kept = undefined;
    try {
      dropCheckInInterval(path, platform);
      staleFile = false;
    } catch (error) {
      staleFile = true;
      warn(
        `The Agent could not drop the check-in interval it keeps in ${path}, so it runs at its service command's until it stops: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  return {
    adopt: (interval) => {
      if (interval === null) {
        drop();
      } else {
        keep(interval);
      }
      return current();
    },
    current,
  };
}
