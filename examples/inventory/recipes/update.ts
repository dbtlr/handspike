import { defineTasks } from '@handspike/api/recipe.js';
import type { Check, Finding, Item } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { input as group, state } from './manage.js';
import { findBrew, installed, readBrew, short } from './native.js';
import type { Brew, Kind } from './native.js';

type State = z.infer<typeof state>;

const names = z.array(z.string().min(1)).min(1);
const selection = z
  .strictObject({
    all: z.literal(true).optional(),
    casks: names.optional(),
    formulae: names.optional(),
    groups: names.optional(),
  })
  .refine((s) => [s.all, s.groups, s.formulae ?? s.casks].filter(Boolean).length <= 1);
const before = z.strictObject({
  candidate: z.string().nullable(),
  pinned: z.string().optional(),
  versions: z.array(z.string()),
});
type Row = Awaited<ReturnType<typeof readBrew>>['rows'][number];
type Listing = Map<string, string[]>;

async function listPackages(probe: Brew): Promise<Listing | null> {
  const kinds = ['formula', 'cask'] as const;
  const lists = await Promise.all(kinds.map(async (kind) => installed(probe, kind)));
  if (lists.some((list) => !list)) {
    return null;
  }
  return new Map(
    kinds.flatMap((kind, i) => [...lists[i]!].map(([name, v]) => [`${kind}:${name}`, v] as const)),
  );
}

function propose(
  key: string,
  row: Row | undefined,
  { offers, record, unmanaged }: { offers: boolean; record: State | undefined; unmanaged: boolean },
): Item {
  const base = {
    action: null,
    before: {
      candidate: row?.candidate ?? null,
      ...(row?.pinned ? { pinned: row.pinned } : {}),
      versions: row?.versions ?? [],
    },
    key,
  };
  const hold = (reason: string): Item => ({ ...base, held: true, reason });
  if (unmanaged) {
    return hold('Not managed on this Node. Review a plan first.');
  }
  if (!row?.installed) {
    return hold('Not installed. Review a plan to restore it.');
  }
  if (row.offer === 'current') {
    // After an upgrade whose result was lost, this corrects the managed record.
    const found = record ? { state: { ...record, versions: row.versions } } : {};
    return { ...base, ...found, reason: 'Already at the offered version.' };
  }
  if (row.pinned) {
    return hold(`Pinned at ${row.pinned}.`);
  }
  if (!offers) {
    return hold('Homebrew could not report available versions.');
  }
  if (row.offer !== 'available' || !row.candidate) {
    return hold(
      row.reason ??
        'Availability unknown. Homebrew did not report it, as for an untrusted tap or a cask without versions.',
    );
  }
  return { ...base, action: 'upgrade', reason: `Homebrew offers ${row.candidate}.` };
}

const text = z.string();
const optional = text.nullish();
const flag = z.boolean().nullish();
const metadata = z.object({
  deprecated: flag,
  deprecation_reason: optional,
  disable_reason: optional,
  disabled: flag,
});
const formulaRow = metadata.extend({ full_name: text });
const caskRow = metadata.extend({ full_token: text });
const report = z.object({ casks: z.array(caskRow), formulae: z.array(formulaRow) });
const advisory = z.object({ id: text, severity: optional, summary: optional });
const affected = z.object({ formula: text, vulnerabilities: z.array(advisory) });
const scan = z.object({
  findings: z.array(affected),
  outdated_without_sbom: z.array(text),
  skipped_formulae: z.array(text),
  unscanned_formulae: z.record(text, text),
});
function parse<T>(schema: z.ZodType<T>, raw: string | undefined) {
  try {
    return schema.parse(JSON.parse(raw ?? ''));
  } catch {
    return null;
  }
}
const brief = (long: string) => (long.length > 500 ? `${long.slice(0, 499)}…` : long);

/** A complete listing proves that a known subject missing from it is gone. */
function complete(
  listed: string[],
  known: string[],
  seen: Set<string>,
  findings: Finding[],
): Check {
  const gone = known.filter((key) => !listed.includes(key));
  return {
    covered: [...listed.filter((key) => seen.has(key)), ...new Set(gone)],
    findings,
    outcome: 'complete',
    uncovered: listed.filter((key) => !seen.has(key)),
  };
}

async function lifecycle(probe: Brew, listed: string[], known: string[]): Promise<Check> {
  const info = parse(report, await probe.read(['info', '--json=v2', '--installed']));
  if (!info) {
    return { outcome: 'failed', reason: 'Homebrew could not report its package metadata.' };
  }
  const rows = new Map<string, z.infer<typeof metadata>>([
    ...info.formulae.map((f) => [`formula:${f.full_name}`, f] as const),
    ...info.casks.map((c) => [`cask:${c.full_token}`, c] as const),
  ]);
  const findings = listed.flatMap((key): Finding[] => {
    const row = rows.get(key);
    if (row?.disabled) {
      const message = brief(`Disabled by Homebrew: ${row.disable_reason ?? 'no reason given'}.`);
      return [{ id: `${key}/disabled`, message, severity: 'error', subject: key }];
    }
    if (row?.deprecated) {
      const reason = row.deprecation_reason ?? 'no reason given';
      const message = brief(`Deprecated by Homebrew: ${reason}.`);
      return [{ id: `${key}/deprecated`, message, severity: 'warning', subject: key }];
    }
    return [];
  });
  return complete(listed, known, new Set(rows.keys()), findings);
}

async function vulnerabilities(probe: Brew, listed: string[], known: string[]): Promise<Check> {
  // It exits with an error when it finds something, so only its output says whether it worked.
  const result = parse(scan, await probe.report(['vulns', '--json']));
  if (!result) {
    return { outcome: 'failed', reason: 'The vulnerability lookup gave no usable answer.' };
  }
  const formulae = listed.filter((key) => key.startsWith('formula:'));
  // The scan mixes full names and tokens. One prefix holds a single formula per token.
  const unseen = new Set(
    [
      ...result.skipped_formulae,
      ...result.outdated_without_sbom,
      ...Object.keys(result.unscanned_formulae),
    ].map(short),
  );
  const seen = new Set(formulae.filter((key) => !unseen.has(short(key.slice(8)))));
  const byToken = new Map([...seen].map((key) => [short(key.slice(8)), key]));
  const findings = result.findings.flatMap(({ formula, vulnerabilities: all }) => {
    const subject = byToken.get(short(formula));
    if (!subject) {
      return [];
    }
    const unique = new Map(all.map((v) => [v.id, v]));
    return Array.from(unique.values(), ({ id, severity, summary }): Finding => ({
      id: `${subject}/${id}`,
      message: brief(`${id} (${severity ?? 'unknown severity'}): ${summary ?? 'no summary'}`),
      severity: /^(?:high|critical)$/iu.test(severity ?? '') ? 'error' : 'warning',
      subject,
    }));
  });
  return complete(formulae, known, seen, findings);
}

export function brewTasks(discover: () => Brew | null = findBrew) {
  return defineTasks({
    input: group,
    settings: z.strictObject({ vulnerabilityLookup: z.boolean().default(false) }),
    state,
    tasks: {
      inspect: {
        input: z.strictObject({}),
        async inspect({ known, settings }) {
          const probe = discover();
          const listing = probe && (await listPackages(probe));
          if (!listing) {
            const failed: Check = { outcome: 'failed', reason: 'Cannot list Homebrew packages.' };
            return { lifecycle: failed };
          }
          const listed = [...listing.keys()];
          return {
            lifecycle: await lifecycle(probe, listed, known.lifecycle ?? []),
            ...(settings.vulnerabilityLookup
              ? {
                  vulnerabilities: await vulnerabilities(
                    probe,
                    listed,
                    known.vulnerabilities ?? [],
                  ),
                }
              : {}),
          };
        },
      },
      update: {
        async apply(item, { managed }) {
          const { candidate, versions } = before.parse(item.before);
          const { key } = item;
          const kind: Kind = key.startsWith('cask:') ? 'cask' : 'formula';
          const probe = discover();
          const old = probe && (await listPackages(probe));
          if (!old || !candidate) {
            return { outcome: 'failed', reason: 'Cannot list Homebrew packages. Nothing changed.' };
          }
          const recorded = (name: string, now: string[]) =>
            managed[name] ? { state: { ...managed[name], versions: now } } : {};
          const current = old.get(key) ?? [];
          if (current.includes(candidate)) {
            const after = { upgradeCommandRan: false, versions: current };
            return { after, outcome: 'verified', ...recorded(key, current) };
          }
          if (!Bun.deepEquals(current.toSorted(), versions.toSorted())) {
            return { outcome: 'failed', reason: 'The installed version changed. Run it again.' };
          }
          // A full tap name would grant that tap trust. An installed token is unambiguous.
          const token = short(key.slice(kind.length + 1));
          const ok = await probe.upgrade(['upgrade', `--${kind}`, token]);
          const fresh = await listPackages(probe);
          if (!fresh) {
            return { outcome: 'uncertain', reason: 'Cannot verify the Homebrew result.' };
          }
          const also = [...new Set([...old.keys(), ...fresh.keys()])]
            .filter((name) => name !== key)
            .filter((name) => !Bun.deepEquals(old.get(name), fresh.get(name)))
            .map((name) => {
              const now = fresh.get(name) ?? [];
              const moved = {
                after: { versions: now },
                before: { versions: old.get(name) ?? [] },
                key: name,
              };
              return now.length ? Object.assign(moved, recorded(name, now)) : moved;
            });
          const reached = fresh.get(key) ?? [];
          if (reached.includes(candidate) && ok) {
            const after = { upgradeCommandRan: true, versions: reached };
            return { after, also, outcome: 'verified', ...recorded(key, reached) };
          }
          if (Bun.deepEquals(reached, current)) {
            const reason =
              'Homebrew did not upgrade it. Check pinned dependencies, tap trust and permissions.';
            return { also, outcome: 'failed', reason };
          }
          return {
            also,
            outcome: 'uncertain',
            reason: `Homebrew ended with ${reached.join(', ') || 'nothing'} installed. Check it.`,
          };
        },
        input: selection,
        async plan(context, { all, casks, formulae, groups }) {
          const { managed, otherGroups, preview, schedule } = context;
          if (casks && schedule) {
            return { blocked: 'A schedule cannot upgrade casks. Request them by name.' };
          }
          if (all && !schedule) {
            return { blocked: 'Only a schedule can cover every installed formula.' };
          }
          const known = new Set([...Object.keys(context.groups), ...otherGroups]);
          const unknown = groups?.filter((name) => !known.has(name));
          if (unknown?.length) {
            return { blocked: brief(`Unknown group: ${unknown.join(', ')}.`) };
          }
          const probe = discover();
          if (!probe) {
            return { blocked: 'Homebrew not found in standard prefixes.' };
          }
          if (!preview && (await probe.read(['update'])) === undefined) {
            return { blocked: 'Homebrew could not refresh its metadata. Nothing was upgraded.' };
          }
          const reading = await readBrew([], probe, 50_000);
          if (reading.coverage === 'partial') {
            return { blocked: reading.note };
          }
          const { offers, rows } = reading;
          const byKey = new Map(rows.map((row) => [row.key, row]));
          const selected = new Set(
            groups?.flatMap((name) =>
              (context.groups[name]?.formulae ?? []).map((f) => `formula:${f}`),
            ),
          );
          const mine = Object.keys(managed).filter((key) => key.startsWith('formula:'));
          const named = [
            ...(formulae ?? []).map((name) => `formula:${name}`),
            ...(casks ?? []).map((name) => `cask:${name}`),
          ];
          const wanted = () => {
            if (named.length) {
              return named;
            }
            if (all) {
              return rows.filter((r) => r.kind === 'formula').map((r) => r.key);
            }
            return groups ? mine.filter((key) => selected.has(key)) : mine;
          };
          return [...new Set(wanted())].toSorted().map((key) =>
            propose(key, byKey.get(key), {
              offers,
              record: managed[key],
              unmanaged: !all && !Object.hasOwn(managed, key),
            }),
          );
        },
      },
    },
  });
}
