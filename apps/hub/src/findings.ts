import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { findings } from '@handspike/api/tasks.js';
import type { Check, Findings, Run, StoredCheck } from '@handspike/api/tasks.js';

type Row = Findings['entries'][number];
const stored = findings.shape.entries;

function read(dir: string, recipe: string): Row[] {
  const path = join(dir, `findings-${recipe}.json`);
  return existsSync(path) ? stored.parse(JSON.parse(readFileSync(path, 'utf8'))) : [];
}

/** A recipe keeps an ID unique within one check only, so another check may reuse it. */
const identify = ({ id, subject }: { id: string; subject: string }) =>
  JSON.stringify([subject, id]);

/** Merge one check. Only a covered subject can lose a finding. */
export function mergeCheck(previous: StoredCheck | undefined, check: Check, at: string) {
  const before = previous?.findings ?? [];
  if (check.outcome === 'failed') {
    const kept: StoredCheck = {
      findings: before,
      lastComplete: previous?.lastComplete ?? null,
      latest: { at, outcome: 'failed', reason: check.reason },
      uncovered: previous?.uncovered ?? [],
    };
    return {
      stored: kept,
      summary: {
        cleared: [],
        opened: [],
        outcome: 'failed' as const,
        reason: check.reason,
        uncovered: kept.uncovered.length,
      },
    };
  }
  const covered = new Set(check.covered);
  const known = new Map(before.map((f) => [identify(f), f]));
  const next: StoredCheck = {
    findings: [
      ...before.filter((f) => !covered.has(f.subject)),
      ...check.findings.map((f) => ({
        ...f,
        firstSeen: known.get(identify(f))?.firstSeen ?? at,
        lastSeen: at,
      })),
    ],
    lastComplete: at,
    latest: { at, outcome: 'complete' },
    uncovered: check.uncovered,
  };
  const open = new Set(next.findings.map(identify));
  return {
    stored: next,
    summary: {
      cleared: before.filter((f) => !open.has(identify(f))).map((f) => f.id),
      opened: next.findings.filter((f) => !known.has(identify(f))).map((f) => f.id),
      outcome: 'complete' as const,
      uncovered: check.uncovered.length,
    },
  };
}

export function knownSubjects(dir: string, recipe: string, node: string, task: string) {
  return Object.fromEntries(
    read(dir, recipe)
      .filter((row) => row.node === node && row.task === task)
      .map((row) => [row.check, [...new Set(row.findings.map((f) => f.subject))]]),
  );
}

export function saveChecks(
  dir: string,
  recipe: string,
  at: { node: string; task: string; time: string },
  checks: Record<string, Check>,
) {
  const { node, task, time } = at;
  const rows = new Map(
    read(dir, recipe).map((r) => [JSON.stringify([r.node, r.task, r.check]), r]),
  );
  const summaries: NonNullable<Run['checks']> = {};
  for (const [check, result] of Object.entries(checks)) {
    const key = JSON.stringify([node, task, check]);
    const previous = rows.get(key);
    const { stored: next, summary } = mergeCheck(previous, result, time);
    rows.set(key, { ...next, check, node, task });
    summaries[check] = summary;
  }
  const path = join(dir, `findings-${recipe}.json`);
  const tmp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(tmp, JSON.stringify([...rows.values()]), { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
  return summaries;
}

/** Without a valid workspace `nodes` is null, and every stored entry is listed. */
export function listFindings(dir: string, recipe: string, nodes: Set<string> | null): Findings {
  const rows = read(dir, recipe);
  if (nodes) {
    return { entries: rows.filter((row) => nodes.has(row.node)), recipe };
  }
  if (!rows.length) {
    throw new Error('Invalid workspace');
  }
  return { entries: rows, recipe, warning: 'Workspace unavailable. Showing every stored finding.' };
}
