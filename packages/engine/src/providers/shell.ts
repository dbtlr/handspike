import { captureFile } from '../capture/files.js';
import type { Provider } from '../capture/types.js';
import { childPath } from '../executor/path.js';

/** Every startup file zsh and bash read, in the order a login shell reads them. */
const startupFiles = [
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.zlogin',
  '.profile',
  '.bash_profile',
  '.bashrc',
];

export const shell: Provider = {
  id: 'shell',
  description: 'zsh and bash startup files and the login shell.',
  appliesTo: () => true,
  async capture(ctx) {
    const files = await Promise.all(
      startupFiles.map((name) => captureFile(ctx.executor, childPath('~', name))),
    );
    const present = files.filter((f) => f.exists);
    const local = await Promise.all(
      ['.zprofile.local', '.zshrc.local', '.bash_profile.local', '.bashrc.local'].map(
        async (name) => ({
          path: `~/${name}`,
          exists: (await captureFile(ctx.executor, childPath('~', name))).exists,
        }),
      ),
    );
    return {
      status: 'captured',
      summary: `${present.length} startup files (${present.map((f) => f.path.slice(2)).join(', ') || 'none'})`,
      data: {
        loginShell: ctx.env.SHELL ?? null,
        files: present,
        missing: files.filter((f) => !f.exists).map((f) => f.path),
        // Machine-only files are never read (ADR-0029); state records only that they exist.
        local,
      },
    };
  },
};
