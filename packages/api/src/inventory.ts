import { z } from 'zod';

import { changeRequest, changeReply } from './changes.js';
import { nodeName } from './connection.js';
import { taskReply, taskRequest } from './tasks.js';

export const accountName = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_.-]*$/u)
  .refine((value) => value.toLowerCase() !== 'root');
export const platform = z.enum(['darwin', 'linux']);
export const authority = z.strictObject({ account: accountName, os: platform });
export const permission = authority.extend({
  allowApply: z.boolean().optional(),
  allowScheduled: z.boolean().optional(),
});
export type Permission = z.infer<typeof permission>;
export type Authority = z.infer<typeof authority>;

const field = z.string().min(1);
const labels = z.record(field, field);
const view = z.strictObject({
  columns: labels.optional(),
  details: labels.optional(),
  id: field,
  title: field.optional(),
});
const row = z.record(z.string(), z.json());
const note = z.string().min(1).max(512);
export const observation = z
  .strictObject({
    coverage: z.enum(['complete', 'partial']),
    note: note.optional(),
    observedAt: z.iso.datetime(),
    rows: z.array(row),
    view: view.optional(),
  })
  .superRefine((value, ctx) => {
    const id = value.view?.id ?? 'key';
    const keys = new Set<string>();
    if (value.coverage === 'partial' && !value.note) {
      ctx.addIssue({ code: 'custom', message: 'A partial reading needs a public note.' });
    }
    for (const item of value.rows) {
      const key = item[id];
      if (typeof key !== 'string' || !key.length || keys.has(key)) {
        ctx.addIssue({ code: 'custom', message: 'Expected unique nonempty observation keys.' });
        return;
      }
      keys.add(key);
    }
  });
export type Observation = z.infer<typeof observation>;
export const groups = z.record(z.string(), z.json());
export type Groups = z.infer<typeof groups>;
export const inventoryLimit = 2 * 1024 * 1024;
export const readTimeout = 60000;
export const command = z.strictObject({
  authority,
  change: changeRequest.optional(),
  code: field,
  groups,
  id: z.uuid(),
  revision: field,
  task: taskRequest.optional(),
});
export type InventoryCommand = z.infer<typeof command>;
/** Ask for the result of an action that was sent before, by its command ID. */
export const collect = z.strictObject({
  collect: z.uuid(),
  /** The action needed root, so only the root helper can say what became of it. */
  privileged: z.literal(true).optional(),
});
/** The Agent holds no result for that command, so the result is lost. */
export const unknownCommand = z.strictObject({ id: z.uuid(), unknown: z.literal(true) });
export const reply = z.strictObject({
  id: z.uuid(),
  result: z.union([observation, changeReply, taskReply]).nullable(),
  revision: field,
});
export const reading = observation.safeExtend({ receivedAt: z.iso.datetime(), revision: field });
export type Reading = z.infer<typeof reading>;
const attempt = z.strictObject({
  at: z.iso.datetime(),
  outcome: z.enum(['complete', 'partial', 'refused', 'failed']),
  partial: reading.optional(),
  reason: note.optional(),
  revision: field,
});
export const record = z.strictObject({
  lastComplete: reading.nullable(),
  latest: attempt.nullable(),
  node: nodeName,
  revision: field,
});
export type InventoryRecord = z.infer<typeof record>;
const connection = z.strictObject({
  lastSeen: z.iso.datetime().nullable(),
  status: z.enum(['unpaired', 'unreported', 'connected', 'disconnected']),
});
const entry = record.extend({ connection, historical: z.boolean() });
export const inventoryAnswer = z.strictObject({
  entries: z.array(entry),
  recipe: nodeName,
  warning: note.optional(),
});
export type InventoryAnswer = z.infer<typeof inventoryAnswer>;
