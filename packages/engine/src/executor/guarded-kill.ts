import { renameSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';

import { names } from './exchange.js';
import type { ExpectedEntry, NewEntry } from './executor.js';
import { guardedChange } from './guarded.js';

// For tests: a process that makes one guarded change and kills itself with SIGKILL just before the
// call that changes the disk which `step` names: the nth of them all, counted from 1, or, as
// `exchange n`, the nth exchange of two names. It exits with 0 when the change made fewer calls. No
// handler or `finally` runs after SIGKILL, so the disk is left as a crash leaves it. Each of `saves`
// takes the path's name just before an exchange, in order, as a program that saves by rename does.

const [step, path, backup, expected, next, saves = []] = JSON.parse(process.argv[2] ?? '') as [
  number | string,
  string,
  string | null,
  ExpectedEntry,
  NewEntry,
  string[]?,
];

let calls = 0;
function counted<A extends unknown[], R>(call: (...args: A) => R) {
  return (...args: A): R => {
    calls += 1;
    if (calls === step) {
      process.kill(process.pid, 'SIGKILL');
    }
    return call(...args);
  };
}
const { open } = fs;
Object.assign(fs, {
  chmod: counted(fs.chmod),
  link: counted(fs.link),
  mkdir: counted(fs.mkdir),
  mkdtemp: counted(fs.mkdtemp),
  // A file is made empty and written after, so a kill can leave one cut short.
  open: counted(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    handle.chmod = counted(handle.chmod.bind(handle));
    handle.writeFile = counted(handle.writeFile.bind(handle));
    return handle;
  }),
  rename: counted(fs.rename),
  rmdir: counted(fs.rmdir),
  symlink: counted(fs.symlink),
  unlink: counted(fs.unlink),
});
let exchanges = 0;
const exchange = counted(names.exchange);
names.exchange = (staged, at) => {
  exchanges += 1;
  const save = saves.shift();
  if (save !== undefined) {
    writeFileSync(`${path}.save`, save, { mode: 0o600 });
    renameSync(`${path}.save`, path);
  }
  if (step === `exchange ${exchanges}`) {
    process.kill(process.pid, 'SIGKILL');
  }
  exchange(staged, at);
};
await guardedChange(path, expected, next, backup ?? undefined);
