import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { convertQcow2 } from './qcow2.ts';

const CLUSTER = 65_536;

/**
 * A five-cluster disk: stored, compressed, unallocated, marked as zeros, and stored again. The
 * layout is the header, the L1 table, the L2 table, two stored clusters, then compressed data.
 */
function qcow2(): Buffer {
  const file = Buffer.alloc(CLUSTER * 6);
  file.write('QFI\u00FB', 'latin1');
  file.writeUInt32BE(3, 4);
  file.writeUInt32BE(16, 20);
  file.writeBigUInt64BE(BigInt(CLUSTER * 5), 24);
  file.writeUInt32BE(1, 36);
  file.writeBigUInt64BE(BigInt(CLUSTER), 40);
  file.writeUInt32BE(104, 100);

  const copied = 1n << 63n;
  file.writeBigUInt64BE(BigInt(CLUSTER * 2) | copied, CLUSTER);
  const l2 = CLUSTER * 2;
  file.fill('a', CLUSTER * 3, CLUSTER * 4);
  file.fill('b', CLUSTER * 4, CLUSTER * 5);
  file.writeBigUInt64BE(BigInt(CLUSTER * 3) | copied, l2);
  // Compressed data starts at any byte, and its length counts the sectors after the first one.
  const packed = deflateRawSync(Buffer.alloc(CLUSTER, 'compressed '));
  const start = CLUSTER * 5 + 500;
  packed.copy(file, start);
  const sectors = Math.floor((start + packed.length - 1) / 512) - Math.floor(start / 512);
  file.writeBigUInt64BE((1n << 62n) | (BigInt(sectors) << 54n) | BigInt(start), l2 + 8);
  file.writeBigUInt64BE(1n, l2 + 24);
  file.writeBigUInt64BE(BigInt(CLUSTER * 4) | copied, l2 + 32);
  return file;
}

let source: string;
let target: string;

beforeEach(() => {
  const folder = makeScratchDirectory('test-rig-qcow2');
  source = join(folder, 'disk.qcow2');
  target = join(folder, 'disk.raw');
});

test('writes stored and compressed clusters in place, zeros elsewhere, and grows the disk', async () => {
  writeFileSync(source, qcow2());

  await convertQcow2(source, target, CLUSTER * 8);

  expect(statSync(target).size).toBe(CLUSTER * 8);
  const disk = readFileSync(target);
  const expected = Buffer.alloc(CLUSTER * 8);
  expected.fill('a', 0, CLUSTER);
  Buffer.alloc(CLUSTER, 'compressed ').copy(expected, CLUSTER);
  expected.fill('b', CLUSTER * 4, CLUSTER * 5);
  expect(disk.equals(expected)).toBe(true);
});

test.each([
  ['another format', 0, 0],
  ['a backing file', 15, 1],
  ['encryption', 35, 1],
  ['a feature it does not know', 79, 8],
])('refuses %s', async (_case, offset, value) => {
  const file = qcow2();
  file[offset] = value;
  writeFileSync(source, file);

  await expect(convertQcow2(source, target, CLUSTER * 8)).rejects.toThrow(/qcow2/);
});

test('refuses to make the disk smaller than the image', async () => {
  writeFileSync(source, qcow2());
  await expect(convertQcow2(source, target, CLUSTER * 4)).rejects.toThrow(/larger than/);
});
