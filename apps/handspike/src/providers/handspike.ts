import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { sha256 } from '../capture/files.js';
import type { Provider } from '../capture/types.js';

/** Where handspike installs its own compiled binary: first on PATH, beside the standalone mise. */
export const handspikeBinaryPath = '~/.local/bin/handspike';

/** handspike's own binary on this host, by hash, so plan can compare it with the repo's build. */
export const handspike: Provider = {
  id: 'handspike',
  description: "handspike's own compiled binary in ~/.local/bin.",
  appliesTo: () => true,
  async capture(ctx) {
    const path = join(ctx.home, '.local', 'bin', 'handspike');
    if (!existsSync(path)) {
      return { status: 'captured', summary: 'not installed', data: { exists: false } };
    }
    return {
      status: 'captured',
      summary: 'installed',
      data: { exists: true, sha256: sha256(await readFile(path)) },
    };
  },
};
