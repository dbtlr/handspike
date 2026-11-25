import { statSync } from 'node:fs';
import { join } from 'node:path';

import { captureFile } from '../capture/files.js';
import type { Provider } from '../capture/types.js';

/** Reads the config files the layers own. Which ones comes from the controller (`ctx.files`). */
export const files: Provider = {
  id: 'files',
  description: 'Config files the layers own under files/, such as tmux.conf and starship.toml.',
  appliesTo: () => true,
  async capture(ctx) {
    const captured = await Promise.all(
      ctx.files.map(async (path) => {
        const absolute = join(ctx.home, path.replace(/^~\//, ''));
        const file = await captureFile(ctx.home, absolute);
        return file.exists
          ? { ...file, executable: (statSync(absolute).mode & 0o111) !== 0 }
          : file;
      }),
    );
    const present = captured.filter((f) => f.exists).length;
    return {
      status: 'captured',
      summary: `${present} of ${captured.length} owned files present`,
      data: { files: captured },
    };
  },
};
