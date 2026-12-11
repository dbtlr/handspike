import { existsSync, statSync } from 'node:fs';

// The Fleet configuration repository is a folder on the machine handspike runs on, not a machine
// capture reads, so its readers use `node:fs`. Capture reads through an executor (`capture/files`).

export const isDir = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();
