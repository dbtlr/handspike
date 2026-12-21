import { keyObservation, monitorDigest } from '../capture/sources/keys.js';
import { operation } from '../formula/formula.js';
import { settingsKey } from '../formulas/settings.js';
import { target } from '../settings/hold.js';
import { subject } from '../settings/schema.js';
import { ancestorConflict } from '../settings/values.js';
import { ownedFilePaths, placedRequirements } from './files.js';
import type { Change, Planner } from './types.js';

/** A matching value needs an operation too until the Agent is checking this exact declaration. */
export const keysPlanner: Planner = {
  provider: 'keys',
  async plan(composed, observations, home) {
    const outcome = observations.get('keys');
    if (outcome?.status === 'failed') {
      throw new Error('The Agent could not capture keys');
    }
    const readings = outcome?.status === 'captured' ? keyObservation.parse(outcome.data).keys : [];
    const known = new Map(readings.map((entry) => [subject(entry), entry]));
    const changes: Change[] = [];
    for (const [name, input] of composed.keys ?? []) {
      const observed = known.get(subject(input));
      known.delete(subject(input));
      const item = `${name} in ${input.path}`;
      const current = observed?.monitored === monitorDigest(input.format, target(input, home));
      if (current && observed?.state === 'holds') {
        continue;
      }
      if (current && observed?.state === 'different') {
        changes.push({
          provider: 'keys',
          action: 'update',
          item,
          detail: 'the current value differs from the default and will be kept',
        });
        continue;
      }
      const detail =
        observed?.state === 'conflict' && current
          ? 'contain conflicts with another writer'
          : `${input.hold} ${input.key.join('.')}`;
      const { requires, ...plannedBy } = placedRequirements(
        composed.nativePlacements?.keys.get(name),
        composed,
      );
      changes.push({
        provider: 'keys',
        action: observed?.state === 'missing' ? 'install' : 'update',
        item,
        detail,
        op: operation(settingsKey, input, requires),
        ...plannedBy,
      });
    }
    const files = ownedFilePaths(composed);
    for (const { path, key, format, monitored } of known.values()) {
      if (!monitored) {
        continue;
      }
      // A new file, link or overlapping key supersedes the old declaration. A withdrawal
      // cannot edit its replacement, even if that replacement contains the very same value.
      const superseded =
        files.some((file) => path === file || path.startsWith(`${file}/`)) ||
        [...(composed.keys?.values() ?? [])].some(
          (other) =>
            other.path === path &&
            (other.format !== format || ancestorConflict([other.key, key]) !== undefined),
        );
      changes.push({
        provider: 'keys',
        action: 'remove',
        item: `${key.join('.')} in ${path}`,
        detail: superseded
          ? 'stop monitoring the superseded key'
          : 'stop monitoring and remove only verified additions',
        op: operation(settingsKey, {
          path,
          key,
          format,
          withdraw: true,
          ...(superseded ? { preserve: true } : {}),
        }),
      });
    }
    return changes;
  },
};
