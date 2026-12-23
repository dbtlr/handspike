import {
  appendFileSync,
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { exchangeError, names } from './exchange.js';
import type { ExpectedEntry, NewEntry } from './executor.js';
import { settleInterruptedChange } from './guarded.js';
import { scriptedExecutor } from './scripted.js';

/**
 * Act just before each exchange of a replacement, in order. Every exchange still runs on disk. The
 * second one takes the first back, and a third returns a newer save to the path.
 */
function atExchanges(...before: (() => void)[]) {
  const { exchange } = names;
  const spy = vi.spyOn(names, 'exchange').mockImplementation((staged, path) => {
    before.shift()?.();
    exchange(staged, path);
  });
  onTestFinished(() => spy.mockRestore());
}

/** Schedule an actual save as a removal moves the entry aside. Every file operation still runs on disk. */
function atDisplacement(path: string, before: () => void, after?: () => void) {
  const rename = fs.rename;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (from === path) {
      before();
    }
    await rename(from, to);
    if (from === path) {
      after?.();
    }
  });
  onTestFinished(() => spy.mockRestore());
}

const expected = { sha256: sha256('original'), mode: 0o640 };
function fixture() {
  const home = makeScratchDirectory('guarded');
  const path = join(home, 'file');
  const backup = join(home, 'backup');
  const save = join(home, 'save');
  writeFileSync(path, 'original');
  chmodSync(path, 0o640);
  return { path, backup, save, executor: scriptedExecutor(home) };
}

const refusal = { code: 'ECHANGED', message: expect.stringContaining('plan again') };
const stagingFolders = (path: string) =>
  readdirSync(dirname(path)).filter((name) => name.startsWith('.handspike-'));

/** What is at the path, in a form that shows its content and mode, or its link target. */
function entryAt(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) {
    return 'nothing';
  }
  return info.isSymbolicLink()
    ? `link ${readlinkSync(path)}`
    : `${readFileSync(path, 'utf8')} ${(info.mode & 0o777).toString(8)}`;
}

test('a save just before removal is restored with its own permissions, apart from the backup', async () => {
  const { path, backup, save, executor } = fixture();
  writeFileSync(save, 'replacement', { mode: 0o600 });
  atDisplacement(path, () => renameSync(save, path));
  await expect(executor.guardedChange(path, expected, null, backup)).rejects.toThrow('plan again');
  expect(readFileSync(path, 'utf8')).toBe('replacement');
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(backup, 'utf8')).toBe('original');
  expect(lstatSync(backup).mode & 0o777).toBe(0o640);
});

test('a dangling link saved just before a file conversion is restored with its raw target', async () => {
  const { path, backup, save, executor } = fixture();
  symlinkSync('../missing', save);
  atExchanges(() => renameSync(save, path));
  await expect(executor.guardedChange(path, expected, { target: '/new' }, backup)).rejects.toThrow(
    'plan again',
  );
  expect(readlinkSync(path)).toBe('../missing');
  expect(readFileSync(backup, 'utf8')).toBe('original');
});

async function recoveryPath(work: Promise<void>): Promise<string> {
  const error = await work.catch((failure: Error) => failure);
  expect(error).toMatchObject({ code: 'ECHANGED', message: expect.stringContaining('plan again') });
  const saved = /recovery path: ([^;]+)/.exec(String(error))?.[1];
  expect(saved).toBeDefined();
  return saved!;
}

test.each(['link', 'file'])(
  'a save before the exchange and one before it is taken back both survive, the displaced %s at the reported path',
  async (kind) => {
    const { path, backup, save, executor } = fixture();
    if (kind === 'link') {
      symlinkSync('../missing', save);
    } else {
      writeFileSync(save, 'first save', { mode: 0o600 });
    }
    const second = `${save}-2`;
    writeFileSync(second, 'second save', { mode: 0o644 });
    atExchanges(
      () => renameSync(save, path),
      () => renameSync(second, path),
    );
    const saved = await recoveryPath(
      executor.guardedChange(path, expected, { content: 'planned', mode: 0o644 }, backup),
    );
    expect(entryAt(path)).toBe('second save 644');
    expect(readFileSync(backup, 'utf8')).toBe('original');
    expect(entryAt(saved)).toBe(kind === 'link' ? 'link ../missing' : 'first save 600');
  },
);

test('a write through a descriptor opened before the exchange is found, and stays at the path', async () => {
  const { path, executor } = fixture();
  const opened = openSync(path, 'a');
  onTestFinished(() => closeSync(opened));
  const { exchange } = names;
  const spy = vi.spyOn(names, 'exchange').mockImplementation((staged, at) => {
    exchange(staged, at);
    if (spy.mock.calls.length === 1) {
      writeSync(opened, ' and my key');
    }
  });
  onTestFinished(() => spy.mockRestore());
  await expect(
    executor.guardedChange(path, expected, { content: 'planned', mode: 0o600 }),
  ).rejects.toMatchObject(refusal);
  expect(entryAt(path)).toBe('original and my key 640');
  expect(stagingFolders(path)).toEqual([]);
});

test('an edit in place of the new entry, before the exchange is taken back, survives', async () => {
  const { path, save, executor } = fixture();
  writeFileSync(save, 'first save', { mode: 0o600 });
  atExchanges(
    () => renameSync(save, path),
    () => appendFileSync(path, ' and an edit'),
  );
  const saved = await recoveryPath(
    executor.guardedChange(path, expected, { content: 'planned', mode: 0o644 }),
  );
  expect(entryAt(path)).toBe('planned and an edit 644');
  expect(entryAt(saved)).toBe('first save 600');
});

test('a folder made at the path just before the exchange returns there', async () => {
  const { path, executor } = fixture();
  atExchanges(() => {
    unlinkSync(path);
    mkdirSync(path);
    writeFileSync(join(path, 'inside'), 'theirs');
  });
  await expect(executor.guardedChange(path, expected, { target: '/new' })).rejects.toMatchObject(
    refusal,
  );
  expect(readFileSync(join(path, 'inside'), 'utf8')).toBe('theirs');
  expect(stagingFolders(path)).toEqual([]);
});

test('when the path is emptied before the exchange is taken back, the save stays where later changes find it', async () => {
  const { path, save, executor } = fixture();
  writeFileSync(save, 'first save', { mode: 0o600 });
  atExchanges(
    () => renameSync(save, path),
    () => unlinkSync(path),
  );
  const next = { content: 'planned', mode: 0o644 };
  const saved = await recoveryPath(executor.guardedChange(path, expected, next));
  expect(entryAt(saved)).toBe('first save 600');
  await expect(executor.guardedChange(path, null, next)).rejects.toThrow(saved);
  expect(entryAt(path)).toBe('nothing');
});

test('a save in the gap of a removal is never removed', async () => {
  const { path, backup, executor } = fixture();
  atDisplacement(
    path,
    () => {},
    () => writeFileSync(path, 'save in gap'),
  );
  const saved = await recoveryPath(executor.guardedChange(path, expected, null, backup));
  expect(readFileSync(path, 'utf8')).toBe('save in gap');
  expect(readFileSync(saved, 'utf8')).toBe('original');
  expect(readFileSync(backup, 'utf8')).toBe('original');
});

test.each(['ENOTSUP', 'EINVAL', 'ENOSYS'])(
  'where the names cannot be exchanged (%s), nothing at the path or in its folder changes',
  async (code) => {
    const { path, executor } = fixture();
    const before = [readdirSync(dirname(path)), lstatSync(path).ino];
    const spy = vi.spyOn(names, 'exchange').mockImplementation(() => {
      throw exchangeError(code, 'staged', path);
    });
    onTestFinished(() => spy.mockRestore());
    await expect(
      executor.guardedChange(path, expected, { content: 'planned', mode: 0o644 }),
    ).rejects.toMatchObject({ code, message: expect.stringContaining('cannot replace it safely') });
    expect(entryAt(path)).toBe('original 640');
    expect([readdirSync(dirname(path)), lstatSync(path).ino]).toEqual(before);
  },
);

test('a reader never finds the path missing during a replacement', async () => {
  const { path, executor } = fixture();
  const reader = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const fs = require('node:fs');
       let missing = 0, reads = 0;
       process.on('SIGTERM', () => { console.log(JSON.stringify({ missing, reads })); process.exit(); });
       console.log('ready');
       const look = () => {
         for (let i = 0; i < 2000; i++) { reads++; if (!fs.lstatSync(process.argv[1], { throwIfNoEntry: false })) missing++; }
         setImmediate(look);
       };
       look();`,
      path,
    ],
    { stdout: 'pipe' },
  );
  const output = reader.stdout.getReader();
  await output.read();
  let from: NonNullable<ExpectedEntry> = expected;
  for (let round = 0; round < 21; round += 1) {
    // Every kind of replacement in turn: file to file, file to link, link to file.
    const link = round % 3 === 1;
    const content = `round ${round}`;
    // oxlint-disable-next-line eslint/no-await-in-loop -- each replaces the one before.
    await executor.guardedChange(
      path,
      from,
      link ? { target: `/${content}` } : { content, mode: 0o600 },
    );
    from = link ? { targetHash: sha256(`/${content}`) } : { sha256: sha256(content), mode: 0o600 };
  }
  reader.kill('SIGTERM');
  const { value } = await output.read();
  const seen = JSON.parse(new TextDecoder().decode(value));
  expect(seen.missing).toBe(0);
  expect(seen.reads).toBeGreaterThan(1000);
}, 30_000);

test('when the expected file vanishes just before displacement the caller must replan', async () => {
  const { path, backup, save, executor } = fixture();
  atExchanges(() => renameSync(path, save));
  await expect(
    executor.guardedChange(path, expected, { target: '/new' }, backup),
  ).rejects.toMatchObject({ code: 'ECHANGED', message: expect.stringContaining('plan again') });
  expect(readFileSync(backup, 'utf8')).toBe('original');
  expect(readFileSync(save, 'utf8')).toBe('original');
  expect(await executor.stat(path)).toBeNull();
});

// --- a change that a crash cut short --------------------------------------------------

/** Runs one change in a process that SIGKILLs itself before its `step`th call that changes the disk. */
async function killedAt(step: number, path: string, backup: string, next: NewEntry) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dirname, 'guarded-kill.ts'),
      JSON.stringify([step, path, backup, { sha256: sha256('original'), mode: 0o600 }, next]),
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  const code = await child.exited;
  if (child.signalCode !== 'SIGKILL' && code !== 0) {
    throw new Error(await new Response(child.stderr).text());
  }
  return child.signalCode === 'SIGKILL';
}

test.each<[string, NewEntry, string]>([
  ['replacement', { content: 'next', mode: 0o644 }, 'next 644'],
  ['conversion to a link', { target: '/next' }, 'link /next'],
])(
  'a SIGKILL at any step of a %s leaves the old or the new entry at the path',
  async (_name, next, reached) => {
    const home = makeScratchDirectory('guarded-kill');
    const seen: string[] = [];
    for (let step = 1, killed = true; killed; step += 1) {
      const path = join(home, String(step), 'file');
      mkdirSync(dirname(path));
      writeFileSync(path, 'original', { mode: 0o600 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- the last step is the one not killed.
      killed = await killedAt(step, path, join(home, String(step), 'backups/run/file'), next);
      const left = entryAt(path);
      seen.push(left);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      expect(await settleInterruptedChange(path)).toBe(false);
      expect(entryAt(path)).toBe(left);
      expect(stagingFolders(path)).toEqual([]);
    }
    // The old entry until the exchange, the new one from then on, and kills on both sides of it.
    const at = seen.indexOf(reached);
    expect(at).toBeGreaterThan(1);
    expect(seen.slice(0, at).every((left) => left === 'original 600')).toBe(true);
    expect(seen.slice(at).every((left) => left === reached)).toBe(true);
    expect(seen.length - at).toBeGreaterThan(2);
  },
  60_000,
);

test('a SIGKILL at any step of a removal loses nothing: the next change finds the original or the finished removal', async () => {
  const home = makeScratchDirectory('guarded-kill');
  const { guardedChange } = scriptedExecutor(home);
  let restored = 0;
  for (let step = 1, killed = true; killed; step += 1) {
    const path = join(home, String(step), 'file');
    mkdirSync(dirname(path));
    writeFileSync(path, 'original', { mode: 0o600 });
    // oxlint-disable-next-line eslint/no-await-in-loop -- the last step is the one not killed.
    killed = await killedAt(step, path, join(home, String(step), 'backups/run/file'), null);
    const aside = stagingFolders(path).some((name) =>
      readdirSync(join(dirname(path), name)).includes('original'),
    );
    if (aside) {
      // The next writer sees no file. It must not take that for a file that was never there.
      expect(entryAt(path)).toBe('nothing');
      const create = guardedChange(path, null, { content: 'only my key', mode: 0o644 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      await expect(create).rejects.toMatchObject(refusal);
      expect(entryAt(path)).toBe('original 600');
      restored += 1;
    } else {
      const left = entryAt(path);
      expect(['original 600', 'nothing']).toContain(left);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      await settleInterruptedChange(path);
      expect(entryAt(path)).toBe(left);
    }
    expect(stagingFolders(path)).toEqual([]);
  }
  expect(restored).toBeGreaterThan(0);
}, 60_000);

/**
 * A replacement killed in the middle: a save lands just before the exchange when `saves` is 1, and
 * another just before it is taken back when it is 2. It is killed at the `kill`th exchange, before it
 * runs, or once it has run.
 */
async function killedAtExchange(kill: number, saves: number) {
  const { path, executor } = fixture();
  chmodSync(path, 0o600);
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dirname, 'guarded-kill.ts'),
      JSON.stringify([
        `exchange ${kill}`,
        path,
        undefined,
        { sha256: sha256('original'), mode: 0o600 },
        { target: '/next' },
        ['save one', 'save two'].slice(0, saves),
      ]),
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  await child.exited;
  expect(child.signalCode, await new Response(child.stderr).text()).toBe('SIGKILL');
  const [folder] = stagingFolders(path);
  return { path, executor, held: join(dirname(path), folder!, 'new') };
}

test.each([
  ['before the exchange is taken back', 2, 1, 'link /next', 'save one 600'],
  ['before it is taken back, over a newer save', 2, 2, 'save two 600', 'save one 600'],
  ['once a newer save came out', 3, 2, 'save one 600', 'save two 600'],
])(
  'a SIGKILL %s keeps both entries, and every later change names the one left',
  async (_name, kill, saves, atPath, left) => {
    const { path, held, executor } = await killedAtExchange(kill, saves);
    expect(entryAt(path)).toBe(atPath);
    expect(entryAt(held)).toBe(left);
    await expect(settleInterruptedChange(path)).rejects.toMatchObject({
      code: 'ECHANGED',
      message: expect.stringContaining(held),
    });
    // The same link made again proves nothing about what the exchange displaced.
    unlinkSync(path);
    symlinkSync('/next', path);
    await expect(
      executor.guardedChange(path, { targetHash: sha256('/next') }, null),
    ).rejects.toThrow(held);
    // An empty path takes back nothing that was never verified.
    unlinkSync(path);
    await expect(executor.guardedChange(path, null, { target: '/next' })).rejects.toThrow(held);
    expect(entryAt(path)).toBe('nothing');
    expect(entryAt(held)).toBe(left);
    renameSync(held, `${path}.mine`);
    await executor.guardedChange(path, null, { target: '/next' });
    expect(stagingFolders(path)).toEqual([]);
  },
);

test('a record of a shape this version does not know keeps the entry beside it', async () => {
  const { path } = fixture();
  const dir = join(dirname(path), `.handspike-${sha256('file').slice(0, 16)}-abc123`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'new'), 'theirs');
  writeFileSync(join(dir, 'record'), '{"later":true}');
  await expect(settleInterruptedChange(path)).rejects.toThrow(join(dir, 'new'));
  expect(readFileSync(join(dir, 'new'), 'utf8')).toBe('theirs');
});

/** A path whose entry a crash left aside, as a kill of a removal just after displacement does. */
async function leftAside() {
  const { path, backup, save, executor } = fixture();
  chmodSync(path, 0o600);
  for (let step = 1; lstatSync(path, { throwIfNoEntry: false }) !== undefined; step += 1) {
    await settleInterruptedChange(path);
    await killedAt(step, path, `${backup}/${step}`, null);
  }
  const [folder] = stagingFolders(path);
  return { path, backup, save, executor, original: join(dirname(path), folder!, 'original') };
}

test('a change planned before the crash goes ahead once the original is back', async () => {
  const { path, backup, executor } = await leftAside();
  const planned = { sha256: sha256('original'), mode: 0o600 };
  await executor.guardedChange(path, planned, { content: 'next', mode: 0o600 }, `${backup}/again`);
  expect(entryAt(path)).toBe('next 600');
  expect(readFileSync(`${backup}/again`, 'utf8')).toBe('original');
  expect(stagingFolders(path)).toEqual([]);
});

test('a leftover that does not match the backup is the newer save, and is what comes back', async () => {
  const { path, original, executor } = await leftAside();
  writeFileSync(original, 'saved just before the crash');
  await expect(
    executor.guardedChange(path, null, { content: 'only my key', mode: 0o644 }),
  ).rejects.toMatchObject(refusal);
  expect(entryAt(path)).toBe('saved just before the crash 600');
});

test('a file made at the path since the crash stays, and changes refuse until the original is dealt with', async () => {
  const { path, original, executor } = await leftAside();
  writeFileSync(path, 'made since', { mode: 0o644 });
  const change = () =>
    executor.guardedChange(
      path,
      { sha256: sha256('made since'), mode: 0o644 },
      { content: 'next', mode: 0o644 },
    );
  await expect(change()).rejects.toMatchObject({
    code: 'ECHANGED',
    message: expect.stringContaining(original),
  });
  expect(readFileSync(path, 'utf8')).toBe('made since');
  expect(entryAt(original)).toBe('original 600');
  renameSync(original, `${path}.mine`);
  await change();
  expect(readFileSync(path, 'utf8')).toBe('next');
});

test('two leftovers for one path are never chosen between', async () => {
  const { path, original, executor } = await leftAside();
  const other = `${dirname(original)}2`;
  mkdirSync(other);
  writeFileSync(join(other, 'original'), 'another');
  const change = () => executor.guardedChange(path, null, { content: 'only my key', mode: 0o644 });
  await expect(change()).rejects.toMatchObject(refusal);
  await expect(change()).rejects.toThrow(original);
  await expect(change()).rejects.toThrow(join(other, 'original'));
  expect(entryAt(path)).toBe('nothing');
});

test('a leftover of one path says nothing about another in the folder', async () => {
  const { path, original, executor } = await leftAside();
  await executor.guardedChange(`${path}-2`, null, { content: 'new', mode: 0o600 });
  expect(entryAt(`${path}-2`)).toBe('new 600');
  expect(entryAt(original)).toBe('original 600');
});

test('a crash while the original was put back needs only the cleaning up', async () => {
  const { path, original } = await leftAside();
  linkSync(original, path);
  expect(await settleInterruptedChange(path)).toBe(false);
  expect(entryAt(path)).toBe('original 600');
  expect(stagingFolders(path)).toEqual([]);
});

test('a removal planned over nothing puts back what a crash left aside, and refuses', async () => {
  const { path, executor } = await leftAside();
  await expect(executor.guardedChange(path, null, null)).rejects.toMatchObject(refusal);
  expect(entryAt(path)).toBe('original 600');
});

test('a conflict already reported does not stop a fresh plan, and its recovery path stays', async () => {
  const { path, executor } = fixture();
  atDisplacement(
    path,
    () => {},
    () => writeFileSync(path, 'save in gap', { mode: 0o600 }),
  );
  const next = { content: 'next', mode: 0o600 };
  const saved = await recoveryPath(executor.guardedChange(path, expected, null));
  vi.restoreAllMocks();
  await executor.guardedChange(path, { sha256: sha256('save in gap'), mode: 0o600 }, next);
  expect(entryAt(path)).toBe('next 600');
  expect(readFileSync(saved, 'utf8')).toBe('original');
});
