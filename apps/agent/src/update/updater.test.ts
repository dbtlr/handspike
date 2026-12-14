import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newAttemptIdentity, newInstanceIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { updateAnswerSchema } from '@handspike/api/update.js';
import type { BinaryName } from '@handspike/api/update.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { agentStatePaths } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { expectAttempt, readUpdateRecord, settleAtStart } from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';
import { refuse } from './call-checks.js';
import type { BinaryDownload } from './download.js';
import { startUpdater } from './updater.js';
import type { Updater, UpdaterOptions } from './updater.js';

const instance = newInstanceIdentity();
const platform = process.platform;

let scratch = '';
let paths: AgentStatePaths;
let bin = '';
let agentPath = '';
let cliPath = '';

beforeEach(() => {
  scratch = makeScratchDirectory('update-call');
  paths = agentStatePaths(join(scratch, 'state'));
  mkdirSync(paths.incoming, { recursive: true });
  mkdirSync(paths.staged, { recursive: true });
  bin = join(scratch, 'bin');
  mkdirSync(bin);
  agentPath = join(bin, 'handspike-agent');
  cliPath = join(bin, 'handspike');
  writeFileSync(agentPath, 'old agent', { mode: 0o750 });
  writeFileSync(cliPath, 'old cli', { mode: 0o751 });
});

// What a test's Updater did beside answering.
type Seen = {
  reports: number;
  restarts: number;
  warnings: string[];
  cliAsked: number;
  versions: InstalledVersions;
  /** The binaries the Updater downloaded, in order. */
  downloaded: BinaryName[];
};

function updater(
  installed: Partial<InstalledVersions> = {},
  options: Partial<UpdaterOptions> = {},
): { updater: Updater; seen: Seen } {
  const seen: Seen = {
    cliAsked: 0,
    downloaded: [],
    reports: 0,
    restarts: 0,
    versions: { cli: '0.5.0', installedAgent: '0.5.0', running: '0.5.0', ...installed },
    warnings: [],
  };
  return {
    seen,
    updater: startUpdater({
      download: served(seen),
      instance,
      ownBinary: agentPath,
      paths,
      platform,
      // The CLI beside the Agent states what was placed: the new bytes state 0.6.0.
      refreshCliVersion: async () => {
        seen.cliAsked += 1;
        const cli = readFileSync(cliPath, 'utf8') === cliBytes ? '0.6.0' : '0.5.0';
        seen.versions = { ...seen.versions, cli };
        return cli;
      },
      reportNow: () => {
        seen.reports += 1;
      },
      restart: () => {
        seen.restarts += 1;
      },
      target: 'linux-x64',
      versions: () => seen.versions,
      warn: (message) => seen.warnings.push(message),
      ...options,
    }),
  };
}

const sha256 = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const agentBytes = 'new agent bytes';
const cliBytes = 'new cli bytes';

// The bytes the Hub serves for each program, which a test may replace.
let builds: Record<BinaryName, string> = { agent: agentBytes, cli: cliBytes };
beforeEach(() => {
  builds = { agent: agentBytes, cli: cliBytes };
});

// A download from a Hub serving `builds`, in this process, as `BinaryDownload` says: it writes the
// bytes to `file`, and refuses a download that ends short `download_failed`, and one longer than
// its size or of another hash `hash_mismatch`. `download.test.ts` and `connection-call.test.ts`
// prove the real download over TLS.
const served =
  (seen: Seen): BinaryDownload =>
  async ({ declared, file, program }) => {
    seen.downloaded.push(program);
    const bytes = builds[program];
    try {
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    } catch {
      return refuse('staging_failed', `The Agent could not write the ${program} binary.`);
    }
    if (Buffer.byteLength(bytes) < declared.size) {
      return refuse('download_failed', `The ${program} binary ended short.`);
    }
    return Buffer.byteLength(bytes) === declared.size && sha256(bytes) === declared.sha256
      ? undefined
      : refuse('hash_mismatch', `The ${program} binary does not match its size or SHA-256.`);
  };

const binary = (bytes: string) => ({ sha256: sha256(bytes), size: Buffer.byteLength(bytes) });

type Manifest = Record<string, unknown>;

const manifestFor = (attempt: AttemptIdentity, fields: Manifest = {}): Manifest => ({
  attempt,
  binaries: { agent: binary(agentBytes), cli: binary(cliBytes) },
  target: 'linux-x64',
  version: '0.6.0',
  ...fields,
});

// Makes the update call with `body` as a Hub whose hello named `sender`.
async function call(target: Updater, body: unknown, sender = '0.6.0') {
  const answer = await target.connectionCall(body, sender, new AbortController().signal);
  // Every answer is in the frozen shape the Hub reads.
  updateAnswerSchema.parse(answer.body);
  return answer;
}

async function expectRefused(
  answer: { readonly status: number; readonly body: unknown },
  reason: string,
) {
  expect(answer.status).toBe(422);
  expect(answer.body).toMatchObject({ instance, outcome: 'refused', reason });
  expect((answer.body as { detail: string }).detail).toMatch(/\.$/u);
}

const installedBytes = () => [readFileSync(agentPath, 'utf8'), readFileSync(cliPath, 'utf8')];

// Nothing left of a refused call: no binary written, no set staged, the installed ones untouched.
function expectNothingChanged(): void {
  expect(readdirSync(paths.incoming)).toEqual([]);
  expect(readdirSync(paths.staged)).toEqual([]);
  expect(installedBytes()).toEqual(['old agent', 'old cli']);
}

describe('step 3: the manifest', () => {
  test.each([
    ['no body', undefined],
    ['a body that is not an object', 'manifest'],
    ['a manifest with an unknown field', manifestFor(newAttemptIdentity(), { extra: 1 })],
    [
      'a manifest declaring a binary over 4 GiB',
      manifestFor(newAttemptIdentity(), {
        binaries: { agent: { sha256: sha256(''), size: 4 * 1024 ** 3 + 1 } },
      }),
    ],
  ])('%s is malformed', async (_name, body) => {
    const { seen, updater: target } = updater();
    await expectRefused(await call(target, body), 'malformed');
    expectNothingChanged();
    expect(seen.downloaded).toEqual([]);
  });
});

test('step 4: a manifest whose version is not the one the hello named is version_mismatch', async () => {
  const { updater: target } = updater();
  await expectRefused(
    await call(target, manifestFor(newAttemptIdentity()), '0.7.0'),
    'version_mismatch',
  );
  expectNothingChanged();
});

describe('step 5: update_under_way', () => {
  test('a call while the CLI alone is being put in place is update_under_way', async () => {
    const asked = Promise.withResolvers<string>();
    const { updater: target } = updater(
      { cli: '0.5.0', installedAgent: '0.6.0', running: '0.6.0' },
      { refreshCliVersion: async () => asked.promise },
    );
    const first = await call(
      target,
      manifestFor(newAttemptIdentity(), { binaries: { cli: binary(cliBytes) } }),
    );
    expect(first.status).toBe(202);
    const second = await call(
      target,
      manifestFor(newAttemptIdentity(), { binaries: { cli: binary(cliBytes) } }),
    );
    await expectRefused(second, 'update_under_way');
    asked.resolve('0.6.0');
    await target.idle();
  });

  test('a call once the Agent puts its set in place to restart is update_under_way', async () => {
    const { updater: target } = updater();
    expect((await call(target, manifestFor(newAttemptIdentity()))).status).toBe(202);
    const placing = target.placeForRestart();
    await expectRefused(await call(target, manifestFor(newAttemptIdentity())), 'update_under_way');
    await placing;
  });

  test('a call while the Agent waits for its operation to finish is still taken', async () => {
    const { updater: target } = updater();
    const first = newAttemptIdentity();
    const second = newAttemptIdentity();
    await call(target, manifestFor(first));
    const answer = await call(target, manifestFor(second));
    expect(answer.status).toBe(202);
    // The later call supersedes the earlier set and its attempt.
    expect(readUpdateRecord(paths.update).expected?.attempt).toBe(second);
    expect(readdirSync(paths.staged)).toHaveLength(1);
  });
});

describe('step 6: a set staged for another version', () => {
  test('is discarded with its attempt by a call for another version, even one refused later', async () => {
    const { updater: target } = updater();
    await call(target, manifestFor(newAttemptIdentity()));
    expect(readdirSync(paths.staged)).toHaveLength(1);
    const later = await call(
      target,
      manifestFor(newAttemptIdentity(), { target: 'darwin-arm64', version: '0.7.0' }),
      '0.7.0',
    );
    await expectRefused(later, 'wrong_platform');
    expect(readdirSync(paths.staged)).toEqual([]);
    expect(readUpdateRecord(paths.update).expected).toBeUndefined();
  });

  test('a refused call for the same version leaves the staged set and its attempt valid', async () => {
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    await call(target, manifestFor(attempt));
    const refused = await call(
      target,
      manifestFor(newAttemptIdentity(), { target: 'darwin-arm64' }),
    );
    await expectRefused(refused, 'wrong_platform');
    expect(readdirSync(paths.staged)).toHaveLength(1);
    expect(readUpdateRecord(paths.update).expected).toEqual({ attempt, version: '0.6.0' });
  });
});

describe('step 7: current', () => {
  const atVersion = { cli: '0.6.0', installedAgent: '0.6.0', running: '0.6.0' };

  test('a call to an Agent already at the version answers current, downloads nothing, and changes nothing', async () => {
    const { seen, updater: target } = updater(atVersion);
    const attempt = newAttemptIdentity();
    // Whatever its target and binaries: neither is checked.
    const answer = await call(
      target,
      manifestFor(attempt, {
        binaries: { agent: { sha256: 'f'.repeat(64), size: agentBytes.length } },
        target: 'nowhere-x64',
      }),
    );
    expect(answer).toEqual({
      body: { attempt, instance, outcome: 'current', version: '0.6.0' },
      status: 200,
    });
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [attempt] });
    expect(seen.reports).toBe(1);
    expect(seen.restarts).toBe(0);
    expect(seen.downloaded).toEqual([]);
    expectNothingChanged();
  });

  test('current discards a set staged earlier', async () => {
    const { updater: target } = updater({
      cli: '0.6.0',
      installedAgent: '0.5.0',
      running: '0.6.0',
    });
    // The installed Agent binary is behind, so a set is staged.
    await call(
      target,
      manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } }),
    );
    expect(readdirSync(paths.staged)).toHaveLength(1);
    const { updater: other } = updater(atVersion);
    // A fresh Updater over the same folder answers for a Node that is now at the version.
    const attempt = newAttemptIdentity();
    expect((await call(other, manifestFor(attempt, { binaries: {} }))).status).toBe(200);
    expect(readdirSync(paths.staged)).toEqual([]);
    expect(readUpdateRecord(paths.update).expected).toBeUndefined();
  });
});

describe('step 8: wrong_platform', () => {
  test('a target that is not the Agent’s own is wrong_platform, downloading nothing', async () => {
    const { seen, updater: target } = updater();
    await expectRefused(
      await call(target, manifestFor(newAttemptIdentity(), { target: 'darwin-arm64' })),
      'wrong_platform',
    );
    expectNothingChanged();
    expect(seen.downloaded).toEqual([]);
  });

  test.each([
    ['not built for a release target', { target: undefined }],
    ['without a binary of its own', { ownBinary: undefined }],
  ])(
    'an Agent %s refuses every call that would stage as wrong_platform',
    async (_name, options) => {
      const { updater: target } = updater({}, options);
      await expectRefused(await call(target, manifestFor(newAttemptIdentity())), 'wrong_platform');
      expectNothingChanged();
    },
  );
});

describe('step 9: the binaries', () => {
  test.each([
    ['a binary whose SHA-256 differs', 'new cli bytez', 'hash_mismatch'],
    ['a binary longer than its size', `${cliBytes}!`, 'hash_mismatch'],
    ['a binary shorter than its size', 'new', 'download_failed'],
  ])('%s is %s, and leaves nothing in place', async (_name, bytes, reason) => {
    builds = { ...builds, cli: bytes };
    const { updater: target } = updater();
    await expectRefused(await call(target, manifestFor(newAttemptIdentity())), reason);
    expectNothingChanged();
  });

  test('a listed binary whose program is at the version is neither downloaded nor checked', async () => {
    const { seen, updater: target } = updater({ cli: '0.6.0' });
    const answer = await call(
      target,
      manifestFor(newAttemptIdentity(), {
        binaries: { agent: binary(agentBytes), cli: { sha256: 'f'.repeat(64), size: 3 } },
      }),
    );
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['agent'] });
    expect(seen.downloaded).toEqual(['agent']);
  });

  test.each([
    ['the CLI', { agent: binary(agentBytes) }],
    ['the Agent', { cli: binary(cliBytes) }],
  ])(
    'a manifest that omits %s when it is not at the version is not_at_version, downloading nothing',
    async (_name, binaries) => {
      const { seen, updater: target } = updater();
      await expectRefused(
        await call(target, manifestFor(newAttemptIdentity(), { binaries })),
        'not_at_version',
      );
      expectNothingChanged();
      expect(seen.downloaded).toEqual([]);
    },
  );

  test('a binary that cannot be written where it is staged is staging_failed', async () => {
    const { updater: target } = updater();
    chmodSync(paths.incoming, 0o500);
    try {
      await expectRefused(await call(target, manifestFor(newAttemptIdentity())), 'staging_failed');
    } finally {
      chmodSync(paths.incoming, 0o700);
    }
    expectNothingChanged();
  });
});

describe('an accepted call', () => {
  test('stages what differs, records its attempt, answers at once, and asks for a restart for the Agent', async () => {
    const { seen, updater: target } = updater();
    const attempt = newAttemptIdentity();
    const answer = await call(target, manifestFor(attempt));
    expect(answer).toEqual({
      body: { attempt, instance, outcome: 'accepted', staged: ['agent', 'cli'], version: '0.6.0' },
      status: 202,
    });
    expect(readUpdateRecord(paths.update)).toEqual({
      completed: [],
      expected: { attempt, version: '0.6.0' },
    });
    expect(seen.restarts).toBe(1);
    // Answered before anything is in place: the swap waits for the operation that is working.
    expect(installedBytes()).toEqual(['old agent', 'old cli']);
    expect(readdirSync(paths.incoming)).toEqual([]);

    await target.placeForRestart();
    expect(installedBytes()).toEqual([agentBytes, cliBytes]);
    // Each placed binary keeps the mode of the one it replaced.
    expect(statSync(agentPath).mode & 0o777).toBe(0o750);
    expect(statSync(cliPath).mode & 0o777).toBe(0o751);
    // Nothing is left beside them.
    expect(readdirSync(bin).toSorted()).toEqual(['handspike', 'handspike-agent']);
  });

  test('the next start completes the attempt once both programs state its version', async () => {
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    await call(target, manifestFor(attempt));
    await target.placeForRestart();
    const settled = settleAtStart(
      paths,
      { cli: '0.6.0', installedAgent: '0.6.0', running: '0.6.0' },
      platform,
    );
    expect(settled).toEqual({ completed: [attempt], completedNow: true });
    expect(readdirSync(paths.staged)).toEqual([]);
  });

  test('a crash between staging and the swap leaves the old binaries working, and the next start cleans up', async () => {
    const { updater: target } = updater();
    await call(target, manifestFor(newAttemptIdentity()));
    // A call downloading at the crash leaves its own binaries in incoming/ too.
    mkdirSync(join(paths.incoming, 'a-call'));
    writeFileSync(join(paths.incoming, 'a-call', 'agent'), 'half');
    const settled = settleAtStart(
      paths,
      { cli: '0.5.0', installedAgent: '0.5.0', running: '0.5.0' },
      platform,
    );
    expect(settled).toEqual({ completed: [], completedNow: false });
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
    expectNothingChanged();
  });

  test('the Agent counts as behind when its installed binary is, though the running one is at the version', async () => {
    const { seen, updater: target } = updater({
      cli: '0.6.0',
      installedAgent: '0.5.0',
      running: '0.6.0',
    });
    const answer = await call(
      target,
      manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } }),
    );
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['agent'] });
    expect(seen.restarts).toBe(1);
  });

  test('a large binary is staged whole', async () => {
    const big = 'b'.repeat(3 * 1024 * 1024 + 17);
    builds = { ...builds, agent: big };
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    const answer = await call(
      target,
      manifestFor(attempt, { binaries: { agent: binary(big), cli: binary(cliBytes) } }),
    );
    expect(answer.status).toBe(202);
    await target.placeForRestart();
    expect(readFileSync(agentPath, 'utf8')).toBe(big);
  });
});

// A call staging the CLI alone.
const cliOnly = (attempt: AttemptIdentity) =>
  manifestFor(attempt, { binaries: { cli: binary(cliBytes) } });

describe('a call that stages the CLI alone', () => {
  const agentAtVersion = { installedAgent: '0.6.0', running: '0.6.0' };

  test('places the CLI, completes the attempt, refreshes the CLI version, reports, and does not restart', async () => {
    const { seen, updater: target } = updater(agentAtVersion);
    const attempt = newAttemptIdentity();
    const answer = await call(target, cliOnly(attempt));
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['cli'] });
    await target.idle();
    expect(installedBytes()).toEqual(['old agent', cliBytes]);
    expect(seen.cliAsked).toBe(1);
    expect(seen.versions.cli).toBe('0.6.0');
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [attempt] });
    expect(seen.reports).toBe(1);
    expect(seen.restarts).toBe(0);
    expect(readdirSync(paths.staged)).toEqual([]);
  });

  test('discards the attempt when the placed CLI does not state the version', async () => {
    const { seen, updater: target } = updater(agentAtVersion, {
      refreshCliVersion: async () => undefined,
    });
    await call(target, cliOnly(newAttemptIdentity()));
    await target.idle();
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
    expect(seen.reports).toBe(1);
  });

  test('a CLI that cannot be put in place is a warning, and the attempt is discarded', async () => {
    const { seen, updater: target } = updater(agentAtVersion);
    chmodSync(bin, 0o500);
    try {
      await call(target, cliOnly(newAttemptIdentity()));
      await target.idle();
    } finally {
      chmodSync(bin, 0o700);
    }
    expect(seen.warnings).toHaveLength(1);
    expect(seen.warnings[0]).toContain(cliPath);
    expect(installedBytes()).toEqual(['old agent', 'old cli']);
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
  });
});

test('an attempt recorded earlier by expect-attempt for another version is discarded by step 6', async () => {
  expectAttempt(paths.update, { attempt: newAttemptIdentity(), version: '0.9.0' }, platform);
  const { updater: target } = updater();
  await expectRefused(
    await call(target, manifestFor(newAttemptIdentity(), { target: 'other' })),
    'wrong_platform',
  );
  expect(readUpdateRecord(paths.update).expected).toBeUndefined();
});
