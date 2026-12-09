import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newAttemptIdentity, newInstanceIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { updateAnswerSchema } from '@handspike/api/update.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { agentStatePaths } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { expectAttempt, readUpdateRecord, settleAtStart } from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';
import { startUpdater } from './updater.js';
import type { Updater, UpdaterOptions } from './updater.js';

const boundary = 'updateBoundary42';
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
};

function updater(
  installed: Partial<InstalledVersions> = {},
  options: Partial<UpdaterOptions> = {},
): { updater: Updater; seen: Seen } {
  const seen: Seen = {
    cliAsked: 0,
    reports: 0,
    restarts: 0,
    versions: { cli: '0.5.0', installedAgent: '0.5.0', running: '0.5.0', ...installed },
    warnings: [],
  };
  return {
    seen,
    updater: startUpdater({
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

const binary = (bytes: string) => ({ sha256: sha256(bytes), size: Buffer.byteLength(bytes) });

type Manifest = Record<string, unknown>;

const manifestFor = (attempt: AttemptIdentity, fields: Manifest = {}): Manifest => ({
  attempt,
  binaries: { agent: binary(agentBytes), cli: binary(cliBytes) },
  target: 'linux-x64',
  version: '0.6.0',
  ...fields,
});

// A part of the body: its disposition's name, whether it has a filename, and its content.
type Part = { readonly name: string; readonly filename?: string; readonly content: string };

const manifestPart = (manifest: Manifest | string): Part => ({
  content: typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
  name: 'manifest',
});

const agentPart: Part = { content: agentBytes, filename: 'handspike-agent', name: 'agent' };
const cliPart: Part = { content: cliBytes, filename: 'handspike', name: 'cli' };

const bodyOf = (parts: readonly Part[]): string =>
  `${parts
    .map(
      ({ content, filename, name }) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename === undefined ? '' : `; filename="${filename}"`}\r\n\r\n${content}\r\n`,
    )
    .join('')}--${boundary}--\r\n`;

const requestOf = (body: string, contentType = `multipart/form-data; boundary=${boundary}`) =>
  new Request('http://127.0.0.1/api/v1/update', {
    body,
    headers: { 'content-type': contentType },
    method: 'POST',
  });

async function call(target: Updater, parts: readonly Part[], sender = '0.6.0') {
  const answer = await target.call(requestOf(bodyOf(parts)), sender);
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
    ['a body that is not multipart', requestOf('{}', 'application/json')],
    ['a multipart body with no boundary', requestOf('x', 'multipart/form-data')],
    ['a request with no body', new Request('http://127.0.0.1/', { method: 'POST' })],
  ])('%s is malformed', async (_name, request) => {
    const { updater: target } = updater();
    await expectRefused(await target.call(request, '0.6.0'), 'malformed');
    expectNothingChanged();
  });

  test.each([
    ['a body with no part', []],
    [
      'a first part that is not the manifest',
      [agentPart, manifestPart(manifestFor(newAttemptIdentity()))],
    ],
    ['a manifest that is not JSON', [manifestPart('{not json')]],
    [
      'a manifest with an unknown field',
      [manifestPart(manifestFor(newAttemptIdentity(), { extra: 1 }))],
    ],
    [
      'a manifest declaring a binary over 4 GiB',
      [
        manifestPart(
          manifestFor(newAttemptIdentity(), {
            binaries: { agent: { sha256: sha256(''), size: 4 * 1024 ** 3 + 1 } },
          }),
        ),
      ],
    ],
    ['a manifest past 64 KiB', [manifestPart(`{"pad":"${'x'.repeat(64 * 1024)}"}`)]],
  ])('%s is malformed', async (_name, parts) => {
    const { updater: target } = updater();
    await expectRefused(await call(target, parts), 'malformed');
    expectNothingChanged();
  });

  test('framing past 64 KiB is malformed', async () => {
    const { updater: target } = updater();
    const long = `--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\nX-Pad: ${'p'.repeat(70 * 1024)}\r\n\r\n{}\r\n--${boundary}--`;
    await expectRefused(await target.call(requestOf(long), '0.6.0'), 'malformed');
  });

  test('a manifest sent as a file part, with any content type, is read', async () => {
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    const answer = await call(target, [
      { ...manifestPart(manifestFor(attempt)), filename: 'manifest.json' },
      agentPart,
      cliPart,
    ]);
    expect(answer.status).toBe(202);
  });
});

test('step 4: a manifest whose version is not the header’s is version_mismatch', async () => {
  const { updater: target } = updater();
  const parts = [manifestPart(manifestFor(newAttemptIdentity())), agentPart, cliPart];
  await expectRefused(await call(target, parts, '0.7.0'), 'version_mismatch');
  expectNothingChanged();
});

describe('step 5: update_under_way', () => {
  test('a call while the CLI alone is being put in place is update_under_way', async () => {
    const asked = Promise.withResolvers<string>();
    const { updater: target } = updater(
      { cli: '0.5.0', installedAgent: '0.6.0', running: '0.6.0' },
      { refreshCliVersion: async () => asked.promise },
    );
    const first = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { binaries: { cli: binary(cliBytes) } })),
      cliPart,
    ]);
    expect(first.status).toBe(202);
    const second = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { binaries: { cli: binary(cliBytes) } })),
      cliPart,
    ]);
    await expectRefused(second, 'update_under_way');
    asked.resolve('0.6.0');
    await target.idle();
  });

  test('a call once the Agent puts its set in place to restart is update_under_way', async () => {
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    expect(
      (await call(target, [manifestPart(manifestFor(attempt)), agentPart, cliPart])).status,
    ).toBe(202);
    const placing = target.placeForRestart();
    await expectRefused(
      await call(target, [manifestPart(manifestFor(newAttemptIdentity())), agentPart, cliPart]),
      'update_under_way',
    );
    await placing;
  });

  test('a call while the Agent waits for its operation to finish is still taken', async () => {
    const { updater: target } = updater();
    const first = newAttemptIdentity();
    const second = newAttemptIdentity();
    await call(target, [manifestPart(manifestFor(first)), agentPart, cliPart]);
    const answer = await call(target, [manifestPart(manifestFor(second)), agentPart, cliPart]);
    expect(answer.status).toBe(202);
    // The later call supersedes the earlier set and its attempt.
    expect(readUpdateRecord(paths.update).expected?.attempt).toBe(second);
    expect(readdirSync(paths.staged)).toHaveLength(1);
  });
});

describe('step 6: a set staged for another version', () => {
  test('is discarded with its attempt by a call for another version, even one refused later', async () => {
    const { updater: target } = updater();
    await call(target, [manifestPart(manifestFor(newAttemptIdentity())), agentPart, cliPart]);
    expect(readdirSync(paths.staged)).toHaveLength(1);
    const later = await call(
      target,
      [
        manifestPart(
          manifestFor(newAttemptIdentity(), { target: 'darwin-arm64', version: '0.7.0' }),
        ),
      ],
      '0.7.0',
    );
    await expectRefused(later, 'wrong_platform');
    expect(readdirSync(paths.staged)).toEqual([]);
    expect(readUpdateRecord(paths.update).expected).toBeUndefined();
  });

  test('a refused call for the same version leaves the staged set and its attempt valid', async () => {
    const { updater: target } = updater();
    const attempt = newAttemptIdentity();
    await call(target, [manifestPart(manifestFor(attempt)), agentPart, cliPart]);
    const refused = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { target: 'darwin-arm64' })),
    ]);
    await expectRefused(refused, 'wrong_platform');
    expect(readdirSync(paths.staged)).toHaveLength(1);
    expect(readUpdateRecord(paths.update).expected).toEqual({ attempt, version: '0.6.0' });
  });
});

describe('step 7: current', () => {
  const atVersion = { cli: '0.6.0', installedAgent: '0.6.0', running: '0.6.0' };

  test('a call to an Agent already at the version answers current and changes nothing', async () => {
    const { seen, updater: target } = updater(atVersion);
    const attempt = newAttemptIdentity();
    // Whatever its target and binaries: neither is checked.
    const answer = await call(target, [
      manifestPart(
        manifestFor(attempt, {
          binaries: { agent: { sha256: 'f'.repeat(64), size: agentBytes.length } },
          target: 'nowhere-x64',
        }),
      ),
      agentPart,
    ]);
    expect(answer).toEqual({
      body: { attempt, instance, outcome: 'current', version: '0.6.0' },
      status: 200,
    });
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [attempt] });
    expect(seen.reports).toBe(1);
    expect(seen.restarts).toBe(0);
    expectNothingChanged();
  });

  test('current discards a set staged earlier', async () => {
    const { updater: target } = updater({
      cli: '0.6.0',
      installedAgent: '0.5.0',
      running: '0.6.0',
    });
    // The installed Agent binary is behind, so a set is staged.
    await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } })),
      agentPart,
    ]);
    expect(readdirSync(paths.staged)).toHaveLength(1);
    const { updater: other } = updater(atVersion);
    // A fresh Updater over the same folder answers for a Node that is now at the version.
    const attempt = newAttemptIdentity();
    expect((await call(other, [manifestPart(manifestFor(attempt, { binaries: {} }))])).status).toBe(
      200,
    );
    expect(readdirSync(paths.staged)).toEqual([]);
    expect(readUpdateRecord(paths.update).expected).toBeUndefined();
  });

  test.each([
    ['a binary part longer than its declared size', [{ ...agentPart, content: `${agentBytes}!` }]],
    ['a part the manifest does not list', [agentPart, cliPart, { ...cliPart, name: 'other' }]],
  ])('under current, %s is still malformed', async (_name, binaries) => {
    const { seen, updater: target } = updater(atVersion);
    const answer = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } })),
      ...binaries,
    ]);
    await expectRefused(answer, 'malformed');
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
    expect(seen.reports).toBe(0);
  });
});

describe('step 8: wrong_platform', () => {
  test('a target that is not the Agent’s own is wrong_platform', async () => {
    const { updater: target } = updater();
    const parts = [
      manifestPart(manifestFor(newAttemptIdentity(), { target: 'darwin-arm64' })),
      agentPart,
      cliPart,
    ];
    await expectRefused(await call(target, parts), 'wrong_platform');
    expectNothingChanged();
  });

  test.each([
    ['not built for a release target', { target: undefined }],
    ['without a binary of its own', { ownBinary: undefined }],
  ])(
    'an Agent %s refuses every call that would stage as wrong_platform',
    async (_name, options) => {
      const { updater: target } = updater({}, options);
      const parts = [manifestPart(manifestFor(newAttemptIdentity())), agentPart, cliPart];
      await expectRefused(await call(target, parts), 'wrong_platform');
      expectNothingChanged();
    },
  );
});

describe('step 9: the binaries', () => {
  const manifest = () => manifestPart(manifestFor(newAttemptIdentity()));

  test.each([
    ['a part with another name', [manifest(), agentPart, cliPart, { ...cliPart, name: 'other' }]],
    ['a repeated part', [manifest(), agentPart, cliPart, cliPart]],
    ['a repeated manifest', [manifest(), manifest(), agentPart, cliPart]],
    [
      'a binary part without a filename',
      [manifest(), agentPart, { content: cliBytes, name: 'cli' }],
    ],
    ['a listed binary with no part', [manifest(), agentPart]],
    [
      'a binary part the manifest does not list',
      [
        manifestPart(
          manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } }),
        ),
        agentPart,
        cliPart,
      ],
    ],
  ])('%s is malformed', async (_name, parts) => {
    const { updater: target } = updater();
    await expectRefused(await call(target, parts), 'malformed');
    expectNothingChanged();
  });

  test('a body cut short is malformed', async () => {
    const { updater: target } = updater();
    const whole = bodyOf([manifest(), agentPart, cliPart]);
    await expectRefused(await target.call(requestOf(whole.slice(0, -30)), '0.6.0'), 'malformed');
    expectNothingChanged();
  });

  test.each([
    [
      'a binary whose SHA-256 differs',
      [manifest(), agentPart, { ...cliPart, content: 'new cli bytez' }],
    ],
    [
      'a binary part longer than its size',
      [manifest(), agentPart, { ...cliPart, content: `${cliBytes}!` }],
    ],
    [
      'a binary part shorter than its size',
      [manifest(), agentPart, { ...cliPart, content: 'new' }],
    ],
  ])('%s is hash_mismatch, and leaves nothing in place', async (_name, parts) => {
    const { updater: target } = updater();
    await expectRefused(await call(target, parts), 'hash_mismatch');
    expectNothingChanged();
  });

  test('a listed binary whose program is at the version is still checked: hash_mismatch', async () => {
    const { updater: target } = updater({ cli: '0.6.0' });
    const parts = [manifest(), agentPart, { ...cliPart, content: 'new cli bytez' }];
    await expectRefused(await call(target, parts), 'hash_mismatch');
    expectNothingChanged();
  });

  test.each([
    ['the CLI', { agent: binary(agentBytes) }, [agentPart]],
    ['the Agent', { cli: binary(cliBytes) }, [cliPart]],
  ])(
    'a manifest that omits %s when it is not at the version is not_at_version',
    async (_name, binaries, parts) => {
      const { updater: target } = updater();
      const answer = await call(target, [
        manifestPart(manifestFor(newAttemptIdentity(), { binaries })),
        ...parts,
      ]);
      await expectRefused(answer, 'not_at_version');
      expectNothingChanged();
    },
  );

  test('a binary that cannot be written where it is staged is staging_failed', async () => {
    const { updater: target } = updater();
    chmodSync(paths.incoming, 0o500);
    try {
      await expectRefused(await call(target, [manifest(), agentPart, cliPart]), 'staging_failed');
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
    const answer = await call(target, [manifestPart(manifestFor(attempt)), agentPart, cliPart]);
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
    await call(target, [manifestPart(manifestFor(attempt)), agentPart, cliPart]);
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
    await call(target, [manifestPart(manifestFor(newAttemptIdentity())), agentPart, cliPart]);
    // A call being read at the crash leaves its own binaries in incoming/ too.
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

  test('a listed binary whose program is at the version is checked and not staged', async () => {
    const { seen, updater: target } = updater({ installedAgent: '0.6.0', running: '0.6.0' });
    const answer = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity())),
      agentPart,
      cliPart,
    ]);
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['cli'] });
    await target.idle();
    expect(seen.restarts).toBe(0);
    expect(installedBytes()).toEqual(['old agent', cliBytes]);
  });

  test('the Agent counts as behind when its installed binary is, though the running one is at the version', async () => {
    const { seen, updater: target } = updater({
      cli: '0.6.0',
      installedAgent: '0.5.0',
      running: '0.6.0',
    });
    const answer = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity(), { binaries: { agent: binary(agentBytes) } })),
      agentPart,
    ]);
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['agent'] });
    expect(seen.restarts).toBe(1);
  });

  test('binary parts may come in either order', async () => {
    const { updater: target } = updater();
    const answer = await call(target, [
      manifestPart(manifestFor(newAttemptIdentity())),
      cliPart,
      agentPart,
    ]);
    expect(answer.body).toMatchObject({ outcome: 'accepted', staged: ['agent', 'cli'] });
  });

  test('a large binary streams to disk and is staged whole', async () => {
    const { updater: target } = updater();
    const big = 'b'.repeat(3 * 1024 * 1024 + 17);
    const attempt = newAttemptIdentity();
    const answer = await call(target, [
      manifestPart(
        manifestFor(attempt, { binaries: { agent: binary(big), cli: binary(cliBytes) } }),
      ),
      { ...agentPart, content: big },
      cliPart,
    ]);
    expect(answer.status).toBe(202);
    await target.placeForRestart();
    expect(readFileSync(agentPath, 'utf8')).toBe(big);
  });
});

// A call carrying the CLI alone.
const cliOnly = (attempt: AttemptIdentity) => [
  manifestPart(manifestFor(attempt, { binaries: { cli: binary(cliBytes) } })),
  cliPart,
];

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
    await call(target, [manifestPart(manifestFor(newAttemptIdentity(), { target: 'other' }))]),
    'wrong_platform',
  );
  expect(readUpdateRecord(paths.update).expected).toBeUndefined();
});
