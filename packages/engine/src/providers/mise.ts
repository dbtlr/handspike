import { join } from 'node:path';

import { captureFile, tilde } from '../capture/files.js';
import type { Provider } from '../capture/types.js';

type MiseEntry = {
  version: string;
  requested_version?: string;
  installed?: boolean;
  active?: boolean;
  source?: { path?: string };
};

export const mise: Provider = {
  id: 'mise',
  description: 'Global mise tools and their configuration.',
  appliesTo: () => true,
  async capture(ctx) {
    const version = await ctx.run('mise', ['--version']);
    if (version === undefined) {
      return { status: 'absent', summary: 'mise is not installed' };
    }
    const listed = await ctx.run('mise', ['ls', '--global', '--json'], { cwd: ctx.home });
    if (listed === undefined || listed.code !== 0) {
      throw new Error(`mise ls failed: ${listed?.stderr.trim() ?? 'no output'}`);
    }
    const raw = JSON.parse(listed.stdout) as Record<string, MiseEntry[]>;
    const tools = Object.fromEntries(
      Object.entries(raw)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, versions]) => [
          name,
          versions.map((v) => ({
            requested: v.requested_version ?? null,
            version: v.version,
            installed: v.installed ?? false,
            active: v.active ?? false,
            source: v.source?.path === undefined ? null : tilde(ctx.home, v.source.path),
          })),
        ]),
    );
    // Newer releases than what is installed, so `latest` shows up as planned updates (ADR-0020).
    const outdatedRun = await ctx.run('mise', ['outdated', '--json'], { cwd: ctx.home });
    const outdatedRaw =
      outdatedRun?.code === 0
        ? (JSON.parse(outdatedRun.stdout || '{}') as Record<
            string,
            { current?: string; latest?: string }
          >)
        : {};
    const outdated = Object.fromEntries(
      Object.entries(outdatedRaw)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, o]) => [name, { current: o.current ?? null, latest: o.latest ?? null }]),
    );
    const config = await captureFile(ctx.home, join(ctx.home, '.config', 'mise', 'config.toml'));
    return {
      status: 'captured',
      summary: `${Object.keys(tools).length} global tools (${Object.keys(tools).join(', ')})`,
      data: { version: version.stdout.trim().split(/\s+/)[0], config, tools, outdated },
    };
  },
};
