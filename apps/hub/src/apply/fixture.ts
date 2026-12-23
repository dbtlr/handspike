import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { DriftSnapshot } from '@handspike/api/drift.js';
import { newInstanceIdentity, newLogIdentity } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { entryDigest, reportSchema } from '@handspike/api/report.js';
import type { Report, ReportEntry } from '@handspike/api/report.js';
import { captureSourceIds } from '@handspike/engine/capture/sources/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';

import { reportRecorder } from '../database/reports.js';

// Fixtures the tests of the plan and the apply share: a Fleet configuration checkout, and a Node's
// reports into a real database.

/** The Hub's time in these tests, `offsetMs` after a fixed instant. */
export const at = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 7, 12) + offsetMs).toISOString();

/** A Fleet configuration checkout holding `files`, each path relative to its root. */
export function writeCheckout(files: Readonly<Record<string, string>>): string {
  const dir = makeScratchDirectory('hub-apply-checkout');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** The checkout of one Debian Node, `node-a`, that owns the files in `owned`, each with its text. */
export const nodeACheckout = (owned: Readonly<Record<string, string>> = {}): string =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    ...Object.fromEntries(
      Object.entries(owned).map(([path, text]) => [`layers/base/files/${path}`, text]),
    ),
  });

export type NodeReport = {
  /** The capture sources' outcomes this report observes; a source not named is `absent` the first time. */
  readonly observed?: Readonly<Record<string, JsonValue>>;
  readonly formulas?: readonly { name: string; version: number }[];
  readonly home?: string | null;
  readonly platform?: string;
  readonly version?: string;
  /** The network change the Agent says it holds after. */
  readonly networkHold?: Report['networkHold'];
  /** The drift snapshot this report carries, as a scheduled check-in does. */
  readonly drift?: DriftSnapshot;
  /** More entries to carry, already built, such as a run's `ended` entry. */
  readonly extra?: readonly Pick<ReportEntry, 'kind' | 'payload'>[];
};

/**
 * Reports for one Node into `database`, in one log: each call carries one more entry for every
 * capture source it names, chained from the entries before. The first call also observes every
 * other source as absent, so the state holds a result for each.
 */
export function nodeReporter(
  database: Database,
  node: NodeIdentity,
  now: () => string = () => at(0),
) {
  const log = newLogIdentity();
  const instance = newInstanceIdentity();
  const entries: ReportEntry[] = [];
  const record = reportRecorder(database, now);
  return {
    entries: () => entries,
    log,
    report(shape: NodeReport = {}) {
      const observed: Record<string, JsonValue> = {};
      if (entries.length === 0) {
        for (const id of captureSourceIds) {
          observed[id] = { provider: id, status: 'absent', summary: `${id} is absent` };
        }
      }
      Object.assign(observed, shape.observed);
      const after = entries.at(-1);
      const fresh: ReportEntry[] = [];
      let before = after?.digest;
      let sequence = entries.length;
      const add = (kind: ReportEntry['kind'], payload: JsonValue) => {
        sequence += 1;
        const body = { kind, occurredAt: now(), payload, sequence };
        const digest = entryDigest(before, body);
        fresh.push({ ...body, digest });
        before = digest;
      };
      for (const payload of Object.values(observed)) {
        add('observed', payload);
      }
      for (const entry of shape.extra ?? []) {
        add(entry.kind, entry.payload);
      }
      entries.push(...fresh);
      const sent: Report = reportSchema.parse({
        after: after === undefined ? undefined : { digest: after.digest, sequence: after.sequence },
        completedAttempts: [],
        drift: shape.drift,
        entries: fresh,
        formulas: shape.formulas ?? [{ name: 'files.file', version: 4 }],
        instance,
        intervalSeconds: 900,
        log: { createdAt: at(-60_000), identity: log, origin: { kind: 'first-start' } },
        networkHold: shape.networkHold,
        node:
          shape.home === null
            ? undefined
            : { home: shape.home ?? '/home/user', platform: shape.platform ?? 'linux' },
        versions: { agent: shape.version ?? '0.4.0' },
      });
      return { answer: record(node, sent), sent };
    },
  };
}
