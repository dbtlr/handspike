import { z } from 'zod';

import { readSettingsFile } from '../../settings/document.js';
import type { RecordedKey } from '../../settings/hold.js';
import { previousKey, status } from '../../settings/hold.js';
import { keyLocation, subject } from '../../settings/schema.js';
import type { KeyLocation } from '../../settings/schema.js';
import { stableJson, valueAt } from '../../settings/values.js';
import { sha256 } from '../files.js';
import type { CaptureSource } from '../types.js';

const reading = keyLocation.extend({
  state: z.enum(['present', 'missing', 'holds', 'different', 'drifted', 'conflict', 'retiring']),
  monitored: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});
export const keyObservation = z.strictObject({ keys: z.array(reading) });

export const monitorDigest = (format: KeyLocation['format'], target: unknown) =>
  sha256(stableJson([format, target]));

/** Read only declared keys. Kept locations outside the scope are reported for retirement, never read. */
export const keys: CaptureSource = {
  id: 'keys',
  description: 'Settings in shared files.',
  appliesTo: () => true,
  async capture(ctx) {
    const held = new Map<string, RecordedKey>();
    for (const row of ctx.kept ?? []) {
      const record = previousKey(row);
      if (record) {
        held.set(subject(record), record);
      }
    }
    const captured: z.infer<typeof reading>[] = [];
    for (const location of ctx.keys ?? []) {
      const { path, key, format } = location;
      const record = held.get(subject(location));
      held.delete(subject(location));
      const file = await ctx.memo(JSON.stringify(['keys', path, format]), () =>
        readSettingsFile(ctx.executor, location),
      );
      const found = valueAt(file.data, key);
      if (record) {
        captured.push({
          path,
          key,
          format,
          state: status(record.target, found, ctx.home),
          monitored: monitorDigest(record.format, record.target),
        });
      } else {
        captured.push({ path, key, format, state: found.present ? 'present' : 'missing' });
      }
    }
    for (const { key, path, format, target } of held.values()) {
      captured.push({
        key,
        path,
        format,
        state: 'retiring',
        monitored: monitorDigest(format, target),
      });
    }
    return {
      status: 'captured',
      summary: `${captured.length} shared settings`,
      data: { keys: captured },
    };
  },
};
