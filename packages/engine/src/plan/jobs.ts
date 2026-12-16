import { operation } from '../formula/formula.js';
import { jobFormula } from '../formulas/jobs.js';
import { jobState } from '../jobs/schema.js';
import type { Job, JobState } from '../jobs/schema.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

function unavailable(job: Job | null, state: JobState | undefined, needsUserManager: boolean) {
  if (!state) {
    return 'awaiting the Agent’s job inventory';
  }
  if (job?.availability === 'session' && job.account) {
    return 'a named account requires unattended availability';
  }
  if (!state.session && (needsUserManager || job?.availability === 'session')) {
    return 'the managed account has no available scheduler session';
  }
  if (job?.account && !state.accounts?.includes(job.account)) {
    return `account ${job.account} has not been verified on this Node`;
  }
  return undefined;
}

export const jobsPlanner: Planner = {
  provider: 'jobs',
  async plan({ host, jobs }, observations) {
    const data = observed<unknown>(observations, 'jobs');
    const state = data === undefined ? undefined : jobState.parse(data);
    const installed = new Map(state?.rows.map((row) => [row.name, row]));
    const changes: Change[] = [];
    for (const name of [...new Set([...(jobs?.keys() ?? []), ...installed.keys()])].toSorted()) {
      const job = jobs?.get(name) ?? null;
      const row = installed.get(name);
      const input = {
        name,
        job,
        system: Boolean(row?.system) || job?.availability === 'unattended' || Boolean(job?.account),
      };
      if (jobFormula.check(input, row ?? null, '')) {
        continue;
      }
      // Retiring a systemd user timer also requires the user manager.
      const reason = unavailable(job, state, host.os === 'debian' && row?.system === false);
      changes.push({
        provider: 'jobs',
        item: name,
        action: job ? (row ? 'update' : 'install') : 'remove',
        detail: jobFormula.describe(input),
        op: { ...operation(jobFormula, input), attended: true },
        ...(reason ? { hold: `jobs:${reason}` } : {}),
      });
    }
    return changes;
  },
};
