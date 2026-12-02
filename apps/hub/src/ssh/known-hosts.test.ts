import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { HostKeyRefusedError } from './errors.js';
import { pinKeys, pinnedKeys } from './known-hosts.js';

const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOfferedKeyOfTheStandInMachine0000000000';
const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherKeyNobodyOffers00000000000000000';

let file = '';

beforeEach(() => {
  file = join(makeScratchDirectory('known-hosts'), 'known_hosts');
});

describe('pinning keys', () => {
  test('keeps every pin when many first contacts pin at once', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `node-${index}`);
    await Promise.all(names.map((name) => pinKeys(file, name, [key])));
    const text = readFileSync(file, 'utf8');
    for (const name of names) {
      expect(pinnedKeys(text, name)).toEqual([key]);
    }
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test('waits while another Hub process holds the lock file, then pins', async () => {
    writeFileSync(`${file}.lock`, `${process.pid} ${hostname()}\n`);
    const pinning = pinKeys(file, 'node-a', [key]);
    await Bun.sleep(150);
    expect(existsSync(file)).toBe(false);
    rmSync(`${file}.lock`);
    await pinning;
    expect(pinnedKeys(readFileSync(file, 'utf8'), 'node-a')).toEqual([key]);
  });

  test('waits while a process on another machine holds the lock file', async () => {
    const exited = Bun.spawnSync(['true']).pid;
    writeFileSync(`${file}.lock`, `${exited} node-b.example.com\n`);
    const pinning = pinKeys(file, 'node-a', [key]);
    await Bun.sleep(150);
    expect(existsSync(file)).toBe(false);
    rmSync(`${file}.lock`);
    await pinning;
    expect(pinnedKeys(readFileSync(file, 'utf8'), 'node-a')).toEqual([key]);
  });

  test('takes over a lock file left by a Hub process on this machine that has exited', async () => {
    const exited = Bun.spawnSync(['true']).pid;
    writeFileSync(`${file}.lock`, `${exited} ${hostname()}\n`);
    await pinKeys(file, 'node-a', [key]);
    expect(pinnedKeys(readFileSync(file, 'utf8'), 'node-a')).toEqual([key]);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test('stops waiting for the lock file at once when cancelled, and pins nothing', async () => {
    writeFileSync(`${file}.lock`, `${process.pid} ${hostname()}\n`);
    const controller = new AbortController();
    const pinning = pinKeys(file, 'node-a', [key], controller.signal);
    await Bun.sleep(100);
    const cancelledAt = Date.now();
    controller.abort();
    await expect(pinning).rejects.toThrow();
    expect(Date.now() - cancelledAt).toBeLessThan(1000);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.lock`)).toBe(true);
  });

  test('stops waiting for an earlier pin of this process at once when cancelled', async () => {
    writeFileSync(`${file}.lock`, `${process.pid} ${hostname()}\n`);
    const first = pinKeys(file, 'node-a', [key]);
    const controller = new AbortController();
    const second = pinKeys(file, 'node-b', [key], controller.signal);
    await Bun.sleep(100);
    controller.abort();
    await expect(second).rejects.toThrow();
    rmSync(`${file}.lock`);
    await first;
    expect(pinnedKeys(readFileSync(file, 'utf8'), 'node-b')).toEqual([]);
  });

  test('writes nothing when the same keys were pinned meanwhile', async () => {
    await pinKeys(file, 'node-a', [key]);
    await pinKeys(file, 'node-a', [key]);
    expect(readFileSync(file, 'utf8')).toBe(`node-a ${key}\n`);
  });

  test('refuses, and writes nothing, when other keys were pinned meanwhile', async () => {
    await pinKeys(file, 'node-a', [key]);
    await expect(pinKeys(file, 'node-a', [other])).rejects.toBeInstanceOf(HostKeyRefusedError);
    expect(readFileSync(file, 'utf8')).toBe(`node-a ${key}\n`);
  });
});
