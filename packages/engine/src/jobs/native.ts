import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { readText } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { NeedsSudoError, requireSudo } from '../executor/sudo.js';
import { systemName } from '../formulas/adoption/shared.js';
import { installationFiles, systemFolders } from './installation.js';
import { renderRunner, zoneReader } from './runner.js';
import { scheduler, StillUnloadingError } from './scheduler.js';
import { installedJob, jobDigest, timeZone } from './schema.js';
import type { JobInput, InstalledJob } from './schema.js';

const roots = {
  linux: '/var/lib/handspike-jobs',
  macos: '/var/db/handspike-jobs',
};
const sessionRoot = (executor: Executor) => childPath(executor.home, '.local/state/handspike/jobs');

const record = z.strictObject({
  row: installedJob,
  account: z.string().regex(/^[a-z_][a-z0-9_-]{0,63}$/u),
  uid: z.string().regex(/^\d+$/u),
  os: systemName,
  zoneHistory: z.literal(true).optional(),
  runnerHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
type RecordOnDisk = z.infer<typeof record>;

function paths(directory: string) {
  return {
    directory,
    metadata: childPath(directory, 'installation.json'),
    runner: childPath(directory, 'runner.pl'),
    enabled: childPath(directory, 'enabled'),
    retired: childPath(directory, 'retired'),
    zones: childPath(directory, 'zones'),
    events: childPath(directory, 'events.jsonl'),
  };
}

function manager(executor: Executor, data: RecordOnDisk, directory: string) {
  const { row, os, account, uid } = data;
  return scheduler(
    executor,
    os,
    row.system,
    uid,
    `dev.handspike.job.${row.name}.${row.installation}`,
    paths(directory).runner,
    account,
  );
}

async function installations(executor: Executor) {
  const found = [];
  for (const root of [sessionRoot(executor), roots.linux, roots.macos]) {
    const info = await executor.stat(root);
    if (!info) {
      continue;
    }
    if (info.type !== 'directory') {
      throw new Error('cannot inspect the jobs folder');
    }
    const entries = await executor.list(root);
    if (!entries) {
      throw new Error('the jobs folder changed during inspection');
    }
    for (const id of entries) {
      if (!z.uuidv4().safeParse(id).success) {
        continue;
      }
      const files = paths(childPath(root, id));
      if ((await executor.stat(files.directory))?.type !== 'directory') {
        throw new Error('cannot inspect the job installation');
      }
      const raw = await readText(executor, files.metadata);
      if (raw === null) {
        if (await executor.stat(files.enabled)) {
          throw new Error('missing job installation record');
        }
        continue;
      }
      const data = record.parse(JSON.parse(raw));
      if (
        data.row.installation !== id ||
        root !== (data.row.system ? roots[data.os] : sessionRoot(executor))
      ) {
        throw new Error('inconsistent job installation record');
      }
      const retired = (await executor.stat(files.retired)) !== null;
      if (data.row.system && !retired) {
        await systemFolders(executor, data.os, root, files.directory, false);
      }
      found.push({ data, files, retired });
    }
  }
  return found;
}

async function matches(executor: Executor, path: string, digest: string) {
  const info = await executor.stat(path);
  if (info?.type !== 'file' || (info.mode & 0o022) !== 0) {
    return false;
  }
  const bytes = await executor.readFile(path);
  return bytes !== null && sha256(bytes) === digest;
}

// A runner can be appending the last line while the Agent captures the schedule.
async function readZones(executor: Executor, path: string, installedAt: string) {
  if ((await executor.stat(path))?.type !== 'file') {
    throw new Error('Missing job zone history');
  }
  const lines = ((await readText(executor, path)) ?? '').split('\n');
  lines.pop();
  return lines.map((line, i) => {
    const match = /^(0|[1-9][0-9]{0,11}) ([A-Za-z0-9_+/-]+)$/u.exec(line);
    if (!match || (i === 0) !== (match[1] === '0')) {
      throw new Error('Invalid job zone history');
    }
    return {
      since: i === 0 ? installedAt : new Date(Number(match[1]) * 1000).toISOString(),
      zone: match[2]!,
    };
  });
}

/** Keep the installed identity even when the user scheduler cannot confirm registration. */
export async function readJobs(
  executor: Executor,
  { session = true, name }: { session?: boolean; name?: string } = {},
): Promise<InstalledJob[]> {
  const result: InstalledJob[] = [];
  for (const { data, files, retired } of await installations(executor)) {
    if (retired || (name !== undefined && data.row.name !== name)) {
      continue;
    }
    const native = manager(executor, data, files.directory);
    const enabled = await readText(executor, files.enabled);
    let registered =
      (data.row.system || session) &&
      (await native.state()) === 'active' &&
      enabled !== null &&
      (await matches(executor, files.runner, data.runnerHash)) &&
      (await executor.stat(files.events))?.type === 'file';
    for (const file of native.files) {
      registered &&= await matches(executor, file.path, sha256(file.text));
    }
    result.push(
      installedJob.parse({
        ...data.row,
        enabled: enabled !== null,
        installedAt: enabled ?? data.row.installedAt,
        ...(data.zoneHistory && enabled !== null
          ? { zones: await readZones(executor, files.zones, enabled) }
          : {}),
        registered,
      }),
    );
  }
  return result.toSorted((a, b) => a.name.localeCompare(b.name));
}

export async function evidenceFiles(executor: Executor): Promise<string[]> {
  const result: string[] = [];
  for (const { files } of await installations(executor)) {
    if ((await executor.stat(files.events))?.type === 'file') {
      result.push(files.events);
    }
  }
  return result;
}

async function output(executor: Executor, program: string, args: string[]) {
  const result = await executor.run(program, args);
  if (result?.code !== 0) {
    throw new Error(`could not inspect the Node with ${program}`);
  }
  return result.stdout.trim();
}

// Once enabled is gone, a runner taking the lock cannot start work. A runner
// already past the check must release the lock before launchd can unload it.
const idle = String.raw`
use Fcntl qw(:DEFAULT :flock);
sysopen my $events,$ARGV[0],O_RDONLY|O_NOFOLLOW|O_NONBLOCK or exit 1;
-f $events or exit 1;
flock($events, LOCK_EX | LOCK_NB) or exit 2;
`;

type Installation = Awaited<ReturnType<typeof installations>>[number];

async function requireIdle(executor: Executor, { files }: Installation) {
  if (await executor.stat(files.events)) {
    const lock = await executor.run('/usr/bin/perl', ['-e', idle, '--', files.events]);
    if (lock?.code !== 0) {
      throw new Error('the job may still be active, apply again when it finishes');
    }
  }
}

async function requireOwnDefinitions(executor: Executor, { data, files }: Installation) {
  for (const file of manager(executor, data, files.directory).files) {
    if (
      (await executor.stat(file.path)) &&
      !(await matches(executor, file.path, sha256(file.text)))
    ) {
      throw new Error('another scheduler definition is in place');
    }
  }
}

/** The installations of a job that a change or a removal retires. */
async function installationsOf(executor: Executor, input: JobInput) {
  const found: Installation[] = [];
  for (const installation of await installations(executor)) {
    const { data, retired } = installation;
    if (retired || data.row.name !== input.name) {
      continue;
    }
    if (data.row.system) {
      if (!input.system) {
        throw new NeedsSudoError();
      }
      await requireSudo(executor);
    }
    found.push(installation);
  }
  return found;
}

/** Turns an installation off, checks that no command runs, and unregisters it. Its evidence stays. */
async function retire(executor: Executor, installation: Installation) {
  const { data, files } = installation;
  const native = manager(executor, data, files.directory);
  const publisher = installationFiles(executor, data.row.system);
  const enabled = await readText(executor, files.enabled);
  if (enabled !== null) {
    await publisher.remove(files.enabled, enabled);
  }
  await requireIdle(executor, installation);
  await requireOwnDefinitions(executor, installation);
  await native.stop();
  for (const file of native.files) {
    if (await executor.stat(file.path)) {
      await publisher.remove(file.path, file.text);
    }
  }
  await native.reload();
  if ((await native.state()) !== 'absent') {
    throw new Error('the schedule is still registered');
  }
  await publisher.create(files.retired, '');
}

/**
 * Retires an installation that a change replaces. When that fails while the schedule is still active
 * and the scheduler has not begun to unload it, turns it on again with its first activation time, so
 * its history continues. A start that came due meanwhile is caught up or reported as missed, as
 * after any other pause. Otherwise the job stays off, which its installation shows.
 */
async function replace(executor: Executor, installation: Installation) {
  const { data, files } = installation;
  const enabled = await readText(executor, files.enabled);
  try {
    await retire(executor, installation);
  } catch (error) {
    if (enabled !== null && !(error instanceof StillUnloadingError)) {
      try {
        const registered =
          (await manager(executor, data, files.directory).state()) === 'active' &&
          (await executor.stat(files.enabled)) === null;
        if (registered) {
          await installationFiles(executor, data.row.system).create(files.enabled, enabled);
        }
      } catch {
        // The job stays off, which its installation shows. The first failure says why.
      }
    }
    throw error;
  }
}

async function currentZone(executor: Executor) {
  // The scheduler does not inherit the Agent's TZ.
  const result = await executor.run('/usr/bin/perl', [
    '-e',
    `${zoneReader} delete $ENV{TZ}; print current_zone();`,
  ]);
  const zone = timeZone.safeParse(result?.stdout.trim());
  if (result?.code !== 0 || !zone.success) {
    throw new Error('Set a named time zone on the Node before installing scheduled jobs');
  }
  return zone.data;
}

export async function changeJob(executor: Executor, input: JobInput): Promise<void> {
  if (input.system) {
    await requireSudo(executor);
  }
  const { job, name } = input;
  if (!job) {
    for (const installation of await installationsOf(executor, input)) {
      await retire(executor, installation);
    }
    return;
  }
  const kernel = await output(executor, '/usr/bin/uname', ['-s']);
  const os = systemName.parse(kernel === 'Darwin' ? 'macos' : kernel.toLowerCase());
  const uid = await output(executor, '/usr/bin/id', ['-u']);
  const user = await output(executor, '/usr/bin/id', ['-un']);
  const account = job.account ?? user;
  const system = job.availability === 'unattended';
  if (system && !input.system) {
    throw new NeedsSudoError();
  }
  if (!system && account !== user) {
    throw new Error('unsupported job account');
  }
  if (account !== user) {
    await output(executor, '/usr/bin/id', ['-u', account]);
  }
  if (os === 'macos' && !system) {
    await output(executor, '/bin/launchctl', ['print', `gui/${uid}`]);
  }
  const installation = randomUUID();
  const root = system ? roots[os] : sessionRoot(executor);
  const files = paths(childPath(root, installation));
  const runner = renderRunner(input, installation, files.directory, executor.home);
  const data = record.parse({
    row: {
      name,
      installation,
      installedAt: new Date().toISOString(),
      schedule: job.schedule,
      digest: jobDigest(job),
      system,
      registered: false,
    },
    account,
    uid,
    os,
    zoneHistory: true,
    runnerHash: sha256(runner),
  });
  const native = manager(executor, data, files.directory);
  if ((await native.state()) !== 'absent') {
    throw new Error('another scheduler entry already exists');
  }
  // Verify every prerequisite before retiring a working runner.
  const replaced = await installationsOf(executor, input);
  for (const old of replaced) {
    await requireOwnDefinitions(executor, old);
    await requireIdle(executor, old);
  }
  if (system) {
    await systemFolders(executor, os, root, files.directory, true);
  }
  // Sampled again at activation.
  await currentZone(executor);
  for (const old of replaced) {
    await replace(executor, old);
  }
  const { create: write } = installationFiles(executor, system);
  await write(files.metadata, JSON.stringify(data));
  await write(files.events, '', { account });
  await write(files.runner, runner);
  for (const file of native.files) {
    await write(file.path, file.text, { definition: true });
  }
  await native.start();
  if ((await native.state()) !== 'active') {
    throw new Error('the schedule did not register');
  }
  const zone = await currentZone(executor);
  await write(files.zones, `0 ${zone}\n`, { account });
  await write(files.enabled, new Date().toISOString());
}
