import { isDeepStrictEqual } from 'node:util';

import { redactString, redactText, redactValue } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import type { Drift, Formula, FormulaContext } from './formula.js';

// Keeping the desired state an operation reached, and checking it again for drift.
// `runOperations` decides what a completed operation keeps with `keep`; the Agent stores it, the
// latest for each thing, and `recheck` checks every thing it holds on a scheduled check-in.

/**
 * What a completed operation leaves for the Agent to keep, about the thing its id names.
 *
 * - `record`: keep this recorded form, replacing what was kept for the thing.
 * - `retire`: the operation removed the thing; forget what was kept for it.
 * - `refused`: the recorded form held what redaction would change, so nothing of it is kept. The
 *   thing is reported as unchecked, with the reason, until a later operation on it.
 * - `move`: what was kept for `from` is kept for `to` instead, with this recorded form, keeping
 *   how it fared when last checked again. The operation's own id names neither.
 * - `none`: the formula keeps nothing; what was kept for the thing stays as it was.
 */
export type Kept =
  | { kind: 'record'; formula: string; formulaVersion: number; recorded: unknown }
  | {
      kind: 'move';
      from: string;
      to: string;
      formula: string;
      formulaVersion: number;
      recorded: unknown;
    }
  | { kind: 'retire' }
  | { kind: 'refused'; formula: string; formulaVersion: number; reason: string }
  | { kind: 'none' };

/**
 * One thing the Agent keeps: the operation id that names it, the formula and version that reached
 * it, and its recorded form, or null for a marker, which records why the thing cannot be checked:
 * the recorded form was refused, or the Agent no longer holds the formula version. When
 * the Agent finds it no longer holds the version, it replaces the recorded form with a marker, which
 * stays until a later operation on the thing replaces it: holding the version again does not bring
 * the recorded form back.
 */
export type KeptThing = {
  thing: string;
  formula: string;
  formulaVersion: number;
  recorded: unknown;
  /** Why a marker cannot be checked. Present exactly when `recorded` is null. */
  unchecked?: string;
};

/**
 * How one kept thing fared when checked again. `holds`, or one of the drift outcomes, with a line
 * of what was found or why it could not be checked, redacted and cut to fit a report.
 */
export type Rechecked = {
  thing: string;
  outcome: 'holds' | 'drifted' | 'unrecognized' | 'unchecked';
  detail: string;
};

/**
 * What a completed operation keeps: the formula's recorded form of its inputs and what its last
 * probe found (`Drift.record`, given the executor's `home`, so a value can be put in the `~/` form
 * before it is fingerprinted), or the inputs themselves for a formula that states no drift. A
 * recorded form that the recorded schema rejects, that redaction would change, or that
 * does not come back unchanged from JSON, is refused, never kept, and so are inputs kept as they
 * are that the formula's own `redact` would change, and a `record` that throws. A refusal's reason
 * never holds the recorded form. It never throws, so keeping never fails an operation.
 */
export function keep(formula: Formula, inputs: unknown, found: unknown, home: string): Kept {
  if (formula.moves !== undefined) {
    // A move keeps only a recorded form the other formula would keep, and otherwise leaves what
    // was kept where it was.
    try {
      const { from, to, formula: target, inputs: targetInputs } = formula.moves(inputs);
      const kept = keep(target, targetInputs, found, home);
      return kept.kind === 'record' ? { ...kept, from, kind: 'move', to } : { kind: 'none' };
    } catch {
      return { kind: 'none' };
    }
  }
  if (formula.drift === 'none') {
    return { kind: 'none' };
  }
  const { name, version } = formula;
  const refused = (reason: string): Kept => ({
    kind: 'refused',
    formula: name,
    formulaVersion: version,
    reason,
  });
  try {
    const drift = formula.drift;
    let recorded: unknown;
    if (drift === undefined) {
      if (formula.redact !== undefined && !isDeepStrictEqual(formula.redact(inputs), inputs)) {
        return refused(`its inputs hold a value ${name} redacts`);
      }
      recorded = inputs;
    } else {
      try {
        recorded = drift.record(inputs, found, home);
      } catch {
        return refused(`${name} could not make its recorded form`);
      }
      if (recorded === null) {
        return { kind: 'retire' };
      }
      const parsed = drift.recorded.safeParse(recorded);
      if (!parsed.success) {
        const at = parsed.error.issues.map((i) => i.path.join('.') || 'the whole form');
        return refused(
          redactString(`its recorded form does not fit ${name}'s schema at ${at.join(', ')}`),
        );
      }
    }
    if (stillSecret(recorded)) {
      return refused('its recorded form holds a value redaction would change');
    }
    if (!survivesJson(recorded)) {
      return refused('its recorded form does not come back unchanged from JSON');
    }
    return { kind: 'record', formula: name, formulaVersion: version, recorded };
  } catch {
    return refused(`${name} could not check its recorded form`);
  }
}

/** A fingerprint as `redacted` writes it, which redaction has already made of a secret. */
const fingerprintForm = /^<redacted [0-9a-f]{8}>$/;

/**
 * True when redaction would change a value in `value`, other than a fingerprint, which
 * a recorded form holds in place of a secret and which redaction would only fingerprint again.
 */
function stillSecret(value: unknown): boolean {
  const walk = (before: unknown, after: unknown): boolean => {
    if (typeof before === 'string') {
      return before !== after && !fingerprintForm.test(before);
    }
    if (Array.isArray(before)) {
      return before.some((item, i) => walk(item, (after as unknown[])[i]));
    }
    if (before !== null && typeof before === 'object') {
      const other = after as Record<string, unknown>;
      return Object.entries(before).some(([k, v]) => walk(v, other[k]));
    }
    return false;
  };
  return walk(value, redactValue(value));
}

function survivesJson(value: unknown): boolean {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && isDeepStrictEqual(JSON.parse(text), value);
  } catch {
    return false;
  }
}

export type RecheckOptions = {
  /** The longest detail a result carries, in characters; a longer one is cut, saying how much. */
  detailLength: number;
};

/**
 * Checks every kept thing again through `executor`, one after another, sharing one memo between
 * probes. A prerequisite is checked before its consumer, once per pass. Results stay in
 * the order given. A marker, a formula or version the
 * Agent no longer holds, a recorded form the schema rejects, and a probe that throws are each
 * `unchecked`; a probe that finds an unknown shape is `unrecognized`; a check that fails is
 * `drifted`, with what the probe found. Nothing is backed up or changed: a probe that asks for a
 * backup is `unchecked`. Each detail is redacted, as structure and then as text, and cut
 * to `options.detailLength`.
 */
export async function recheck(
  formulas: ReadonlyMap<string, Formula>,
  executor: Executor,
  kept: readonly KeptThing[],
  options: RecheckOptions,
): Promise<Rechecked[]> {
  const memos = new Map<string, Promise<unknown>>();
  const done = new Map<string, Promise<unknown>>();
  const ctx: FormulaContext = {
    once: <T>(key: string, work: () => Promise<T>): Promise<T> => {
      if (!done.has(key)) {
        done.set(key, work());
      }
      return done.get(key) as Promise<T>;
    },
    outputs: new Map(),
    executor,
    backup: () => Promise.reject(new Error('re-checking backs nothing up')),
    changeWithBackup: () => Promise.reject(new Error('re-checking changes nothing')),
    memo: async <T>(key: string, read: () => Promise<T>): Promise<T> => {
      const held = memos.get(key);
      if (held !== undefined) {
        return (await held) as T;
      }
      const reading = read();
      memos.set(key, reading);
      try {
        return await reading;
      } catch (error) {
        // A read that fails is tried again by the next probe that asks.
        if (memos.get(key) === reading) {
          memos.delete(key);
        }
        throw error;
      }
    },
  };
  const pending = new Map(kept.map((row) => [row.thing, row]));
  const results = new Map<string, Rechecked>();
  async function visit(row: KeptThing): Promise<void> {
    if (results.has(row.thing)) {
      return;
    }
    pending.delete(row.thing);
    const [outcome, detail] = await recheckOne(formulas, ctx, row, async (id) => {
      const dependency = pending.get(id);
      if (dependency) {
        await visit(dependency);
      }
      // Missing, cyclic, failed and drifted checks cannot supply a fresh result.
      if (results.get(id)?.outcome !== 'holds') {
        throw new Error(`no settled check for ${id}`);
      }
    });
    results.set(row.thing, {
      thing: row.thing,
      outcome,
      detail: cut(detail, options.detailLength),
    });
  }
  for (const row of kept) {
    await visit(row);
  }
  return kept.map((row) => results.get(row.thing)!);
}

type Outcome = Rechecked['outcome'];

/** How one kept thing fares, with its detail redacted and not yet cut. */
async function recheckOne(
  formulas: ReadonlyMap<string, Formula>,
  ctx: FormulaContext,
  thing: KeptThing,
  requireCheck: (id: string) => Promise<void>,
): Promise<[Outcome, string]> {
  const unchecked = (why: string): [Outcome, string] => ['unchecked', redactText(why)];
  if (thing.recorded === null) {
    return unchecked(thing.unchecked ?? 'its recorded form was not kept');
  }
  const formula = formulas.get(thing.formula);
  if (formula === undefined) {
    return unchecked(
      `no formula named ${thing.formula} is held here, and version ${thing.formulaVersion} reached it`,
    );
  }
  if (formula.version !== thing.formulaVersion) {
    return unchecked(
      `${formula.name} is at version ${formula.version} here, and version ${thing.formulaVersion} reached it`,
    );
  }
  if (formula.drift === 'none') {
    return unchecked(`${formula.name} keeps nothing to check`);
  }
  const drift: Drift<unknown, unknown, unknown> = formula.drift ?? {
    recorded: formula.inputs,
    record: (inputs) => inputs,
    probe: (context, recorded) => formula.probe(context, recorded),
    holds: (recorded, found, home) => formula.check(recorded, found, home),
  };
  try {
    const parsed = drift.recorded.safeParse(thing.recorded);
    if (!parsed.success) {
      return unchecked(`its recorded form does not fit ${formula.name}'s schema`);
    }
    for (const id of drift.requires?.(parsed.data) ?? []) {
      await requireCheck(id);
    }
    const probed = await drift.probe(ctx, parsed.data);
    if (!probed.known) {
      return [
        'unrecognized',
        shown(
          `${probed.reason}; found ${JSON.stringify(redactValue(probed.findings)) ?? 'nothing'}`,
        ),
      ];
    }
    if (drift.holds(parsed.data, probed.found, ctx.executor.home)) {
      return ['holds', ''];
    }
    return ['drifted', shown(`found ${JSON.stringify(redactValue(probed.found)) ?? 'nothing'}`)];
  } catch (error) {
    return unchecked(error instanceof Error ? error.message : String(error));
  }
}

/** Text made from what a probe found, already redacted as structure, now redacted as text. */
const shown = (text: string): string => redactText(text);

/**
 * The text cut to at most `length` characters, ending with how many were cut, and never in the
 * middle of a character that takes two.
 */
export function cut(text: string, length: number): string {
  if (text.length <= length) {
    return text;
  }
  const whole = (head: string): string => head.replace(/[\uD800-\uDBFF]$/, '');
  for (let size = length; size >= 0; size--) {
    const head = whole(text.slice(0, size));
    const note = `… (${text.length - head.length} more characters)`;
    if (head.length + note.length <= length) {
      return `${head}${note}`;
    }
  }
  return whole(text.slice(0, length));
}
