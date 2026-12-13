import { redactValue } from '../capture/redact.js';
import { resolvePath } from '../executor/executor.js';
import type { Drift, Formula, FormulaContext } from '../formula/formula.js';
import { editSettings, readSettingsFile } from '../settings/document.js';
import { evidence, reconcile, recordedKey, satisfied, status, target } from '../settings/hold.js';
import type { RecordedKey } from '../settings/hold.js';
import { keyVersion, settingsInputs, subject } from '../settings/schema.js';
import type { KeyLocation, SettingsOperation } from '../settings/schema.js';
import { ancestorConflict, blockedAt, valueAt } from '../settings/values.js';
import type { SettingsFound } from '../settings/values.js';

export { ancestorConflict, sameValue } from '../settings/values.js';
export type { SettingsInputs } from '../settings/schema.js';

type Found = SettingsFound & {
  change?: ReturnType<typeof reconcile>;
  state?: ReturnType<typeof status>;
};
type Item = { inputs: SettingsOperation; position: number };

async function read(ctx: FormulaContext, location: KeyLocation) {
  return ctx.memo(JSON.stringify(['settings', location.path, location.format]), () =>
    readSettingsFile(ctx.executor, location),
  );
}

async function writeFileOf(
  ctx: FormulaContext,
  path: string,
  items: Item[],
  written: Map<number, unknown>,
) {
  const first = items[0]!.inputs;
  const conflict = ancestorConflict(items.map((i) => i.inputs.key));
  if (conflict) {
    throw new Error(
      `${conflict[0].join('.')} and ${conflict[1].join(
        '.',
      )}, which lies inside it, are both set in one batch`,
    );
  }
  if (items.some((i) => i.inputs.format !== first.format)) {
    throw new Error('conflicting file formats');
  }
  const file = await readSettingsFile(ctx.executor, first);
  const changes = items.map(({ inputs }) => {
    if (blockedAt(file.data, inputs.key)) {
      throw new Error('a parent key is not a table');
    }
    const change = reconcile(
      inputs,
      valueAt(file.data, inputs.key),
      evidence(inputs, ctx.previous, undefined),
      ctx.executor.home,
    );
    if (change.conflict) {
      throw new Error(change.conflict);
    }
    return change;
  });
  const edits = changes.flatMap((change) => change.edits);
  if (!edits.length) {
    return 'already holds';
  }
  const content = editSettings(file, first.format, edits);
  const backup = await ctx.changeWithBackup(resolvePath(ctx.executor, path), file.expected, {
    content,
    mode: file.expected?.mode ?? 0o600,
  });
  items.forEach(({ position }, index) => written.set(position, changes[index]!.added));
  const action = items.some((i) => 'withdraw' in i.inputs) ? 'updated' : 'set';
  const affected = items.map((item) => item.inputs.key.join('.')).join(', ');
  return `${action} ${affected} in ${path}, kept every other key${backup === null ? '' : `; backup in ${backup}`}`;
}

/** A setting in a shared file (ADR-0013). Only a successful guarded change supplies new evidence. */
export const settingsKey: Formula<SettingsOperation, Found> = {
  name: 'settings.key',
  version: keyVersion,
  privilege: 'user',
  inputs: settingsInputs,
  subject,
  describe: (inputs) =>
    `${'withdraw' in inputs ? 'withdraw' : 'set'} ${inputs.key.join('.')} in ${inputs.path}`,
  redact: (inputs) =>
    'withdraw' in inputs
      ? inputs
      : { ...inputs, value: redactValue(inputs.value, inputs.key.at(-1)) as typeof inputs.value },
  async probe(ctx, inputs) {
    const prior = evidence(inputs, ctx.previous, ctx.written);
    if ('withdraw' in inputs && (inputs.preserve || !Object.keys(prior).length)) {
      return { known: true, found: { present: false } };
    }
    try {
      const file = await read(ctx, inputs);
      const at = blockedAt(file.data, inputs.key);
      if (at && !('withdraw' in inputs)) {
        return {
          known: false,
          reason: 'a parent key is not a table',
          findings: { path: inputs.path, at },
        };
      }
      const found = valueAt(file.data, inputs.key);
      const change = reconcile(inputs, found, prior, ctx.executor.home);
      if (change.conflict) {
        return {
          known: false,
          reason: change.conflict,
          findings: { path: inputs.path, key: inputs.key },
        };
      }
      return { known: true, found: { ...found, change } };
    } catch (error) {
      return {
        known: false,
        reason: error instanceof Error ? error.message : 'cannot read settings',
        findings: { path: inputs.path },
      };
    }
  },
  check: (inputs, found, home) =>
    found.change
      ? found.change.edits.length === 0
      : 'withdraw' in inputs || satisfied(status(target(inputs, home), found, home)),
  drift: {
    recorded: recordedKey,
    record: (inputs, found, home) => {
      if ('withdraw' in inputs) {
        return null;
      }
      const { key, path, format } = inputs;
      return { key, path, format, target: target(inputs, home), added: found.change?.added ?? {} };
    },
    async probe(ctx, recorded) {
      const file = await read(ctx, recorded);
      const found = valueAt(file.data, recorded.key);
      const state = status(recorded.target, found, ctx.executor.home);
      return {
        known: true,
        found: found.present
          ? { present: true, state, value: undefined }
          : { present: false, state },
      };
    },
    holds: (_recorded, found) => found.state !== undefined && satisfied(found.state),
  } satisfies Drift<SettingsOperation, Found, RecordedKey>,
  apply: (ctx, inputs, found) => settingsKey.applyMany!(ctx, [{ inputs, found }]),
  async applyMany(ctx, items) {
    const outcomes: string[] = [];
    const refused = new Map<number, string>();
    const written = new Map<number, unknown>();
    let ok = true;
    for (const [path, group] of Map.groupBy(
      items.map(({ inputs }, position) => ({ inputs, position })),
      (item) => item.inputs.path,
    )) {
      try {
        outcomes.push(await writeFileOf(ctx, path, group, written));
      } catch (error) {
        const detail = `${path}: ${error instanceof Error ? error.message : 'cannot edit settings'}`;
        ok = false;
        if (error instanceof Error && 'code' in error && error.code === 'ECHANGED') {
          for (const { position } of group) {
            refused.set(position, detail);
          }
        } else {
          outcomes.push(detail);
        }
      }
    }
    return {
      ok,
      detail: outcomes.length ? outcomes.join('; ') : (refused.get(0) ?? ''),
      refused,
      written,
    };
  },
};
