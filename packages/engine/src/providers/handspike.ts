import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { sha256 } from '../capture/files.js';
import type { Provider } from '../capture/types.js';

/** Where handspike installs its own compiled binary: first on PATH, beside the standalone mise. */
export const handspikeBinaryPath = '~/.local/bin/handspike';

/** The mode it is installed with; the capture records the installed mode to compare with it. */
export const handspikeBinaryMode = 0o755;

/** handspike's own binary on this host, by hash, so plan can compare it with the repo's build. */
export const handspike: Provider = {
  id: 'handspike',
  description: "handspike's own compiled binary in ~/.local/bin.",
  appliesTo: () => true,
  async capture(ctx) {
    const path = join(ctx.home, '.local', 'bin', 'handspike');
    // Not followed through a link, as the formula's probe is not: a link or a folder there is
    // recorded with no hash, so the plan proposes the install and the formula reports the shape.
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined) {
      return { status: 'captured', summary: 'not installed', data: { exists: false } };
    }
    if (!info.isFile()) {
      return { status: 'captured', summary: 'not a file', data: { exists: true } };
    }
    return {
      status: 'captured',
      summary: 'installed',
      data: { exists: true, sha256: sha256(await readFile(path)), mode: info.mode & 0o7777 },
    };
  },
};
