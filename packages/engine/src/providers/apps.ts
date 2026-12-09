import { entries } from '../capture/files.js';
import type { Provider } from '../capture/types.js';
import { resolvePath } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { brewInfo } from './brew.js';

type Cask = {
  full_token: string;
  artifacts?: unknown[];
};

/** Every string anywhere below a value. */
const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : value !== null && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];

/** The artifact of one kind in a cask, such as its `app` or `uninstall` list. */
const artifact = (cask: Cask, kind: string): unknown[] | undefined =>
  (cask.artifacts ?? []).flatMap((a) =>
    a !== null && typeof a === 'object' && kind in a ? [(a as Record<string, unknown>)[kind]] : [],
  )[0] as unknown[] | undefined;

/**
 * Which installed cask put an app in place. A cask with `app` artifacts names the `.app` it copies. A
 * cask that runs a `.pkg` names none, so it owns the app its `uninstall` steps quit or delete, by bundle
 * id or by `/Applications` path; `zap` is left out, since it trashes leftovers by pattern.
 */
export function caskOwner(
  casks: readonly Cask[],
): (file: string, bundleId: string | null) => string | undefined {
  const byFile = new Map<string, string>();
  const byUninstall = new Map<string, string>();
  for (const cask of casks) {
    for (const app of artifact(cask, 'app') ?? []) {
      if (typeof app === 'string') {
        byFile.set(app.split('/').pop() ?? app, cask.full_token);
      }
    }
    if (artifact(cask, 'pkg') !== undefined) {
      for (const name of strings(artifact(cask, 'uninstall'))) {
        byUninstall.set(name, cask.full_token);
      }
    }
  }
  return (file, bundleId) =>
    byFile.get(file) ??
    (bundleId === null ? undefined : byUninstall.get(bundleId)) ??
    byUninstall.get(`/Applications/${file}`);
}

export const apps: Provider = {
  id: 'apps',
  description: 'Applications in /Applications and ~/Applications, and where each came from.',
  appliesTo: (host) => host.os === 'darwin',
  async capture(ctx) {
    const owner = caskOwner((await brewInfo(ctx))?.casks ?? []);
    const folders = ['/Applications', '~/Applications'];
    const found: {
      name: string;
      path: string;
      bundleId: string | null;
      version: string | null;
      source: string;
    }[] = [];
    for (const folder of folders) {
      for (const name of await entries(ctx.executor, folder)) {
        if (!name.endsWith('.app')) {
          continue;
        }
        const path = childPath(folder, name);
        const plist = await ctx.run('plutil', [
          '-convert',
          'json',
          '-o',
          '-',
          resolvePath(ctx.executor, childPath(path, 'Contents/Info.plist')),
        ]);
        const info = plist?.code === 0 ? (JSON.parse(plist.stdout) as Record<string, unknown>) : {};
        const bundleId =
          typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier : null;
        const cask = owner(name, bundleId);
        found.push({
          name: name.slice(0, -'.app'.length),
          path,
          bundleId,
          version:
            typeof info.CFBundleShortVersionString === 'string'
              ? info.CFBundleShortVersionString
              : null,
          source:
            cask !== undefined
              ? `cask:${cask}`
              : (await ctx.executor.stat(
                    resolvePath(ctx.executor, childPath(path, 'Contents/_MASReceipt')),
                    {
                      follow: true,
                    },
                  )) !== null
                ? 'app-store'
                : 'manual',
        });
      }
    }
    const count = (source: string) => found.filter((a) => a.source.startsWith(source)).length;
    return {
      status: 'captured',
      summary: `${found.length} apps (${count('cask')} casks, ${count('app-store')} App Store, ${count('manual')} manual)`,
      data: { apps: found },
    };
  },
};
