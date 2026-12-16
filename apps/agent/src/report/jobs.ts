import type { CaptureSource } from '@handspike/engine/capture/types.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { managerEnv } from '@handspike/engine/formulas/adoption/service.js';
import { readJobs, evidenceFiles } from '@handspike/engine/jobs/native.js';
import { jobState } from '@handspike/engine/jobs/schema.js';

import { importJournal } from '../state/job-journal.js';
import type { LocalLog } from '../state/log.js';

/** A user scheduler and a system scheduler have different prerequisites. */
export function scheduledJobs(accounts: readonly string[]): CaptureSource {
  return {
    appliesTo: () => true,
    async capture({ host, executor }) {
      const id = await executor.run('/usr/bin/id', ['-u']);
      const uid = id?.stdout.trim();
      if (id?.code !== 0 || !uid || !/^\d+$/u.test(uid)) {
        throw new Error('Could not identify the managed account');
      }
      const login =
        host.os === 'darwin'
          ? await executor.run('/bin/launchctl', ['print', `gui/${uid}`])
          : await executor.run('/usr/bin/systemctl', ['--user', 'show', '--property=Version'], {
              env: managerEnv(uid),
            });
      const session = login?.code === 0;
      // A failed user-bus query can also mean the manager is running but unreachable.
      if (host.os === 'debian' && !session) {
        const manager = await executor.run('/usr/bin/systemctl', [
          '--system',
          'show',
          '--property=ActiveState',
          '--value',
          `user@${uid}.service`,
        ]);
        if (manager?.code !== 0 || manager.stdout.trim() !== 'inactive') {
          throw new Error('Could not verify the systemd user manager state');
        }
      }
      const verified: string[] = [];
      for (const account of accounts) {
        // Avoid launching one process per declaration at the same time.
        // oxlint-disable-next-line eslint/no-await-in-loop
        const answer = await executor.run('/usr/bin/id', ['-u', account]);
        if (answer?.code === 0 && /^\d+$/u.test(answer.stdout.trim())) {
          verified.push(account);
        }
      }
      const rows = await readJobs(executor, { session });
      const data = jobState.parse({
        accounts: verified,
        rows,
        session,
        zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      return { data, status: 'captured', summary: `${rows.length} scheduled jobs` };
    },
    description: 'Installed schedules and availability',
    id: 'jobs',
  };
}

export async function collectJobs(
  executor: Executor,
  log: LocalLog,
  now: Date,
  signal: AbortSignal,
) {
  for (const path of await evidenceFiles(executor)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- import each installation in order, bounding memory.
    await importJournal(log, path, path.split('/').at(-2)!, now.toISOString(), signal);
  }
}
