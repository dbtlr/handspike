import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Which fleet host this machine is. Written once by `handspike host add --this` or by bootstrap, because
 * system hostnames are often generic (`MacBook-Pro`) and do not name the host in the fleet.
 */
export function identityPath(home: string): string {
  return join(home, '.config', 'handspike', 'host');
}

export async function readIdentity(home: string): Promise<string | undefined> {
  const path = identityPath(home);
  if (!existsSync(path)) {
    return undefined;
  }
  const name = (await readFile(path, 'utf8')).trim();
  return name === '' ? undefined : name;
}

export async function writeIdentity(home: string, name: string): Promise<string> {
  const path = identityPath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${name}\n`);
  return path;
}
