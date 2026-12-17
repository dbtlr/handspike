import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { latestDue } from '@handspike/engine/jobs/clock.js';
import { jobState } from '@handspike/engine/jobs/schema.js';
import type { InstalledJob, Occurrence } from '@handspike/engine/jobs/schema.js';
import { z } from 'zod';

import { latestOccurrence } from './activity.js';

const captured = z.object({ data: jobState, status: z.literal('captured') });

export type JobStatus = InstalledJob & {
  zone: string;
  verifiedAt: string;
  mayStillRun: boolean;
  observation: 'captured' | 'unknown';
  scheduledAt?: string;
  occurrence?: Occurrence;
  status: 'pending' | 'awaiting-report' | Occurrence['event'];
};

type Zone = { zone: string; since: string };
type Observation = { payload: string; verifiedAt: string; log: string };

/** An unreadable capture or a new log cannot prove that an installation went away. */
function lastVerified(database: Database, node: NodeIdentity, currentLog: string) {
  const captures = database.query<Observation, [string]>(
    `SELECT payload, occurred_at AS verifiedAt, log FROM state_shift WHERE kind = 'observed'
    AND json_extract(payload, '$.provider') = 'jobs' AND node = ?
    ORDER BY arrival DESC`,
  );
  let observation: JobStatus['observation'] = 'captured';
  let latest:
    | (Pick<JobStatus, 'observation' | 'verifiedAt' | 'zone'> & { rows: InstalledJob[] })
    | undefined;
  const zones: Zone[] = [];
  let earliest = '';
  for (const row of captures.iterate(node)) {
    const result = captured.safeParse(JSON.parse(row.payload));
    if (!result.success) {
      observation = 'unknown';
      continue;
    }
    const { zone, rows } = result.data.data;
    if (!latest) {
      if (row.log !== currentLog) {
        observation = 'unknown';
      }
      latest = { observation, rows, verifiedAt: row.verifiedAt, zone };
      earliest = rows.reduce(
        (time, job) => (job.installedAt < time ? job.installedAt : time),
        row.verifiedAt,
      );
    }
    const previous = zones.at(-1);
    if (previous?.zone === zone) {
      previous.since = row.verifiedAt;
    } else {
      zones.push({ since: row.verifiedAt, zone });
    }
    if (latest.rows.every((job) => job.zones) || row.verifiedAt <= earliest) {
      break;
    }
  }
  return latest && { ...latest, zones };
}

// Apply each change from the first observation in the new zone forward. The
// oldest known zone covers the interval from installation to first report.
function dueAt(job: InstalledJob, zones: readonly Zone[], now: string) {
  let end = now;
  for (const period of zones) {
    const due = latestDue(job.schedule, period.zone, job.installedAt, end);
    if (period === zones.at(-1) || (due && due >= period.since)) {
      return due;
    }
    end = new Date(Date.parse(period.since) - 1).toISOString();
  }
  return undefined;
}

/** The latest due time is an expectation. Only the Agent can establish a miss. */
export function readJobs(
  database: Database,
  node: NodeIdentity,
  now: string,
): JobStatus[] | undefined {
  return database.transaction((): JobStatus[] | undefined => {
    const current = database
      .query<{ log: string; gap: string | null }, [string]>(
        `SELECT l.log, g.created_at AS gap FROM node_log l LEFT JOIN gap g USING (node,log)
     WHERE l.node = ? ORDER BY l.heard DESC LIMIT 1`,
      )
      .get(node);
    if (!current) {
      return undefined;
    }
    const latest = lastVerified(database, node, current.log);
    if (!latest || (latest.observation === 'unknown' && latest.rows.length === 0)) {
      return undefined;
    }
    const { rows, zone, verifiedAt, observation } = latest;
    return rows.map(({ zones, ...row }) => {
      const job: JobStatus = Object.assign(row, {
        mayStillRun: true,
        observation,
        status: 'pending' as const,
        verifiedAt,
        zone: zones?.at(-1)?.zone ?? zone,
      });
      // Metadata also describes a failed installation or a job draining on withdrawal.
      if (row.enabled === false) {
        return job;
      }
      const scheduledAt = dueAt(row, zones?.toReversed() ?? latest.zones, now);
      if (!scheduledAt) {
        return job;
      }
      job.scheduledAt = scheduledAt;
      const evidence = latestOccurrence(database, node, {
        installation: row.installation,
        name: row.name,
        scheduledAt,
      });
      if (evidence?.occurrence) {
        job.occurrence = evidence.occurrence;
        const lost = evidence.occurrence.event === 'started' && evidence.log !== current.log;
        job.status = lost ? 'unknown' : evidence.occurrence.event;
      } else {
        const lost = current.gap !== null && scheduledAt <= current.gap;
        job.status = lost ? 'unknown' : 'awaiting-report';
      }
      return job;
    });
  })();
}
