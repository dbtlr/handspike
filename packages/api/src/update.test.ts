import { describe, expect, test } from 'vite-plus/test';

import { updatePath } from './paths.js';
import {
  binaryNames,
  binarySizeLimit,
  buildTargets,
  framingAllowance,
  manifestPartLimit,
  updateAnswerSchema,
  updateAnswerStatuses,
  updateManifestSchema,
  updateMethod,
  updateParts,
  updateRefusalReasons,
} from './update.js';

// The update call never changes in shape once shipped (ADR-0041), so these tests state its frozen
// shape literally: a change that fails one of them breaks every Hub and Agent at another version.

const attempt = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const instance = '7d1e5b0a-2c4f-4b8e-a1d3-9e6f0c2b5a71';
const sha256 = 'a'.repeat(64);

const manifest = {
  attempt,
  binaries: { agent: { sha256, size: 1024 }, cli: { sha256: 'b'.repeat(64), size: 2048 } },
  target: 'linux-x64',
  version: '0.6.0',
};

test('the call is a POST to /api/v1/update with a manifest part and one part per program', () => {
  expect(updatePath).toBe('/api/v1/update');
  expect(updateMethod).toBe('POST');
  expect(updateParts).toEqual({ agent: 'agent', cli: 'cli', manifest: 'manifest' });
  expect(binaryNames).toEqual(['agent', 'cli']);
});

test('the body’s bounds are 64 KiB of manifest, 64 KiB of framing, and 4 GiB per binary', () => {
  expect(manifestPartLimit).toBe(65_536);
  expect(framingAllowance).toBe(65_536);
  expect(binarySizeLimit).toBe(4_294_967_296);
});

test('the build targets name Loom’s compile targets without their bun- prefix', () => {
  expect(buildTargets).toEqual([
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-arm64-musl',
    'linux-x64',
    'linux-x64-baseline',
    'linux-x64-musl',
  ]);
});

describe('the manifest', () => {
  test('parses with both binaries, with one, and with none', () => {
    expect(updateManifestSchema.parse(manifest)).toEqual(manifest);
    const agentOnly = { ...manifest, binaries: { agent: manifest.binaries.agent } };
    expect(updateManifestSchema.parse(agentOnly)).toEqual(agentOnly);
    const none = { ...manifest, binaries: {} };
    expect(updateManifestSchema.parse(none)).toEqual(none);
  });

  test('takes a target it does not know, so the Agent answers wrong_platform, not malformed', () => {
    expect(updateManifestSchema.parse({ ...manifest, target: 'freebsd-riscv64' }).target).toBe(
      'freebsd-riscv64',
    );
  });

  test.each([
    ['an unknown key', { ...manifest, restarts: true }],
    [
      'an unknown binary',
      { ...manifest, binaries: { ...manifest.binaries, hub: manifest.binaries.agent } },
    ],
    [
      'an unknown key in a binary',
      { ...manifest, binaries: { agent: { sha256, size: 1, url: 'x' } } },
    ],
    ['an attempt in upper case', { ...manifest, attempt: attempt.toUpperCase() }],
    ['an attempt that is not a UUID', { ...manifest, attempt: 'attempt-1' }],
    ['no attempt', { ...manifest, attempt: undefined }],
    ['an empty target', { ...manifest, target: '' }],
    ['a version that is not semantic', { ...manifest, version: '0.6' }],
    [
      'a hash in upper case',
      { ...manifest, binaries: { agent: { sha256: 'A'.repeat(64), size: 1 } } },
    ],
    ['a short hash', { ...manifest, binaries: { agent: { sha256: 'a'.repeat(63), size: 1 } } }],
    ['a size of 0', { ...manifest, binaries: { agent: { sha256, size: 0 } } }],
    ['a fractional size', { ...manifest, binaries: { agent: { sha256, size: 1.5 } } }],
    [
      'a size past 4 GiB',
      { ...manifest, binaries: { agent: { sha256, size: 4 * 1024 ** 3 + 1 } } },
    ],
  ])('refuses %s', (_name, value) => {
    expect(updateManifestSchema.safeParse(value).success).toBe(false);
  });

  test('takes a binary of exactly 4 GiB', () => {
    const largest = { ...manifest, binaries: { agent: { sha256, size: 4 * 1024 ** 3 } } };
    expect(updateManifestSchema.safeParse(largest).success).toBe(true);
  });
});

describe('the answer', () => {
  test('is read only from 200, 202, and 422', () => {
    expect(updateAnswerStatuses).toEqual([200, 202, 422]);
  });

  test('accepted names the attempt, the instance, the staged binaries, and the version', () => {
    const accepted = {
      attempt,
      instance,
      outcome: 'accepted',
      staged: ['agent'],
      version: '0.6.0',
    };
    expect(updateAnswerSchema.parse(accepted)).toEqual(accepted);
  });

  test('current names the attempt, the instance, and the version', () => {
    const current = { attempt, instance, outcome: 'current', version: '0.6.0' };
    expect(updateAnswerSchema.parse(current)).toEqual(current);
  });

  test('refused takes any reason string, so a reason added later still reads', () => {
    const refused = { detail: 'The disk is full.', instance, outcome: 'refused', reason: 'later' };
    expect(updateAnswerSchema.parse(refused)).toEqual(refused);
  });

  test('a reader ignores a field it does not know', () => {
    expect(
      updateAnswerSchema.parse({
        attempt,
        extra: 1,
        instance,
        outcome: 'current',
        version: '0.6.0',
      }),
    ).toEqual({ attempt, instance, outcome: 'current', version: '0.6.0' });
  });

  test.each([
    [
      'an accepted answer staging nothing',
      { attempt, instance, outcome: 'accepted', staged: [], version: '0.6.0' },
    ],
    [
      'an accepted answer staging a binary twice',
      { attempt, instance, outcome: 'accepted', staged: ['cli', 'cli'], version: '0.6.0' },
    ],
    [
      'an accepted answer staging an unknown binary',
      { attempt, instance, outcome: 'accepted', staged: ['hub'], version: '0.6.0' },
    ],
    [
      'an accepted answer whose version is not semantic',
      { attempt, instance, outcome: 'accepted', staged: ['agent'], version: '0.6' },
    ],
    ['an answer without its instance', { attempt, outcome: 'current', version: '0.6.0' }],
    [
      'a refusal whose instance is not an instance identity',
      { detail: 'x', instance: 'x', outcome: 'refused', reason: 'malformed' },
    ],
    ['an unknown outcome', { attempt, instance, outcome: 'queued', version: '0.6.0' }],
    ['a refusal without a reason', { detail: 'x', instance, outcome: 'refused' }],
  ])('refuses %s', (_name, value) => {
    expect(updateAnswerSchema.safeParse(value).success).toBe(false);
  });

  test('the refusal reasons an Agent at this version gives, in the order it checks', () => {
    expect(updateRefusalReasons).toEqual([
      'malformed',
      'version_mismatch',
      'update_under_way',
      'wrong_platform',
      'hash_mismatch',
      'not_at_version',
      'staging_failed',
      'download_failed',
    ]);
  });
});
