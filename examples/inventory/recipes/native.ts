import { z } from 'zod';

type Group = {
  formulae?: string[] | undefined;
  casks?: string[] | undefined;
  taps?: string[] | undefined;
};
type Probe = { mac: boolean; read: (args: string[]) => Promise<string | undefined> };
type Kind = 'formula' | 'cask' | 'tap';

function findBrew(): Probe | null {
  const mac = process.platform === 'darwin';
  const path = mac
    ? '/opt/homebrew/bin:/usr/local/bin'
    : `/home/linuxbrew/.linuxbrew/bin:${Bun.env.HOME}/.linuxbrew/bin`;
  const brew = Bun.which('brew', { PATH: path });
  if (!brew) {
    return null;
  }
  return {
    mac,
    async read(args) {
      const child = Bun.spawn([brew, ...args], {
        cwd: '/',
        env: { ...Bun.env, HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_AUTO_UPDATE: '1' },
        stderr: 'ignore',
        stdout: 'pipe',
      });
      const [text, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return exit === 0 ? text.trim() : undefined;
    },
  };
}

const offer = z.object({
  current_version: z.string().nullish(),
  name: z.string(),
  pinned: z.boolean().optional(),
  pinned_version: z.string().nullish(),
});
const reports = z.object({ casks: z.array(offer), formulae: z.array(offer) });
function offers(text: string | undefined) {
  if (!text) {
    return undefined;
  }
  try {
    return reports.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}
const lines = (text: string) => text.split(/\r?\n/u).filter(Boolean);
const short = (name: string) => name.slice(name.lastIndexOf('/') + 1);
const now = () => new Date().toISOString();

// Brew reports full names and installed versions in mutually exclusive modes.
// Join on the short token only when the two lists agree exactly.
async function installed(probe: Probe, kind: Kind) {
  if (kind === 'tap') {
    const taps = await probe.read(['tap']);
    return taps === undefined
      ? undefined
      : new Map(lines(taps).map((name) => [name, [] as string[]]));
  }
  const listed = new Map<string, string[]>();
  if (kind === 'cask' && !probe.mac) {
    return listed;
  }
  const names = await probe.read(['list', `--${kind}`, '--full-name']);
  const versions = await probe.read(['list', `--${kind}`, '--versions']);
  if (names === undefined || versions === undefined) {
    return undefined;
  }
  const byToken = new Map<string, string[]>();
  for (const line of lines(versions)) {
    const [name, ...values] = line.split(/\s+/u);
    if (!name || !values.length || byToken.has(name)) {
      return undefined;
    }
    byToken.set(name, values);
  }
  for (const full of lines(names)) {
    const values = byToken.get(short(full));
    if (!values) {
      return undefined;
    }
    listed.set(full, values);
    byToken.delete(short(full));
  }
  return byToken.size ? undefined : listed;
}

export async function readBrew(groups: Group[], probe = findBrew()) {
  if (!probe) {
    return {
      coverage: 'partial' as const,
      note: 'Homebrew not found in standard prefixes.',
      observedAt: now(),
      rows: [],
    };
  }
  const requested = {
    cask: groups.flatMap((g) => g.casks ?? []),
    formula: groups.flatMap((g) => g.formulae ?? []),
    tap: groups.flatMap((g) => g.taps ?? []),
  };
  const kinds = ['formula', 'cask', 'tap'] as const;
  const lists = await Promise.all(
    kinds.map(async (kind) => ({ items: await installed(probe, kind), kind })),
  );
  const observedAt = now();
  const pins = await probe.read(['list', '--formula', '--pinned']);
  const updates = offers(await probe.read(['outdated', '--json=v2']));
  const checked = now();
  const rows = lists.flatMap(({ kind, items }) => {
    if (!items) {
      return [];
    }
    const wanted = new Set(requested[kind]);
    const all = new Set([...items.keys(), ...wanted]);
    return [...all].map((name) => {
      const versions = items.get(name);
      const applicable = Boolean(versions) && kind !== 'tap';
      const candidates = kind === 'formula' ? updates?.formulae : updates?.casks;
      const match = candidates?.find((o) => o.name === name || o.name === short(name));
      const pinned =
        match?.pinned ||
        (kind === 'formula' && pins !== undefined && lines(pins).includes(short(name)));
      const availability = () => {
        if (!applicable) {
          return 'not-applicable' as const;
        }
        if (!updates) {
          return 'unknown' as const;
        }
        return match ? ('available' as const) : ('current' as const);
      };
      return {
        candidate: applicable ? (match?.current_version ?? undefined) : undefined,
        installed: Boolean(versions),
        key: `${kind}:${name}`,
        kind,
        name,
        observedAt,
        offer: availability(),
        offerCheckedAt: applicable && updates ? checked : undefined,
        pinned:
          applicable && pinned
            ? (match?.pinned_version ?? (versions?.length === 1 ? versions[0] : undefined))
            : undefined,
        reason: applicable && pinned ? 'Homebrew pin' : undefined,
        selected: wanted.has(name),
        versions: versions ?? [],
      };
    });
  });
  if (lists.some((list) => !list.items)) {
    return { coverage: 'partial' as const, note: 'Incomplete Homebrew listing.', observedAt, rows };
  }
  return { coverage: 'complete' as const, observedAt, rows };
}
