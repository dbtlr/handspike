import type { z } from 'zod';

import { NeedsSudoError } from '../executor/sudo.js';
import type { Formula, FormulaContext, Drift } from '../formula/formula.js';
import { changeJob, readJobs } from '../jobs/native.js';
import { jobInput, jobDigest, installedJob } from '../jobs/schema.js';
import type { JobInput, InstalledJob } from '../jobs/schema.js';

type Found = InstalledJob | null;
async function probe(ctx: FormulaContext, { name }: { name: string }) {
  const rows = await ctx.memo('jobs:list', () => readJobs(ctx.executor));
  return { known: true as const, found: rows.find((row) => row.name === name) ?? null };
}
const recorded = installedJob.pick({ name: true, digest: true, system: true });
const drift: Drift<JobInput, Found, z.infer<typeof recorded>> = {
  recorded,
  probe,
  record: ({ job, name }) =>
    job ? { name, digest: jobDigest(job), system: job.availability === 'unattended' } : null,
  holds: (expected, row) =>
    row?.registered === true && expected.digest === row.digest && row.system === expected.system,
};

export const jobFormula: Formula<JobInput, Found> = {
  name: 'jobs.schedule',
  version: 1,
  privilege: 'user',
  inputs: jobInput,
  subject: ({ name }) => name,
  describe: ({ name, job }) =>
    job
      ? `schedule ${name} as ${job.account ?? 'the managed account'}: ${JSON.stringify(job)}`
      : `remove ${name} (the old schedule may still run until removal is verified)`,
  probe,
  check: ({ job }, row) =>
    job
      ? row?.registered === true &&
        row.digest === jobDigest(job) &&
        row.system === (job.availability === 'unattended')
      : !row,
  async apply({ executor }, input, found) {
    if ((input.system || found?.system) && !executor.sudoAuthorized) {
      throw new NeedsSudoError();
    }
    await changeJob(executor, input);
    return { ok: true, detail: input.job ? 'Installed schedule' : 'Removed schedule' };
  },
  drift,
};
