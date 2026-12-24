import { operation } from '../formula/formula.js';
import { jobFormula } from '../formulas/jobs.js';
import { jobState } from '../jobs/schema.js';
import type { Job, JobState } from '../jobs/schema.js';
import { placedRequirements } from './files.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

/** Why no Node can hold `job` as it is declared, whatever the Node reports. */
export const undeliverableJob = ({
  account,
  availability,
}: Pick<Job, 'account' | 'availability'>): string | undefined =>
  availability === 'session' && account
    ? 'a named account requires unattended availability'
    : undefined;

function unavailable(job: Job | null, state: JobState | undefined, needsUserManager: boolean) {
  const undeliverable = job ? undeliverableJob(job) : undefined;
  if (undeliverable) {
    return undeliverable;
  }
  if (!state) {
    return 'awaiting the Agent’s job inventory';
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
  async plan(composed, observations) {
    const { host, jobs } = composed;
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
      // A job waits for what its recipe's text references. Only a recipe places such a job.
      const { requires, ...plannedBy } = job
        ? placedRequirements(composed.nativePlacements?.jobs.get(name), composed)
        : { requires: [] };
      changes.push({
        provider: 'jobs',
        item: name,
        action: job ? (row ? 'update' : 'install') : 'remove',
        detail: jobFormula.describe(input),
        op: { ...operation(jobFormula, input, requires), attended: true },
        ...plannedBy,
        ...(reason ? { hold: `jobs:${reason}` } : {}),
      });
    }
    return changes;
  },
};
