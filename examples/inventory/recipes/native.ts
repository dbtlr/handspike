import { z } from 'zod';

type Group = {
  formulae?: string[] | undefined;
  casks?: string[] | undefined;
  taps?: string[] | undefined;
};
export type Probe = { read: (args: string[], signal?: AbortSignal) => Promise<string | undefined> };
/** Upgrades use other settings, and a report can matter even when Homebrew exits with an error. */
export type Brew = Probe & {
  report: (args: string[]) => Promise<string>;
  upgrade: (args: string[]) => Promise<boolean>;
};
export type Kind = 'formula' | 'cask' | 'tap';

const quietEnv = {
  HOMEBREW_NO_ANALYTICS: '1',
  HOMEBREW_NO_AUTOREMOVE: '1',
  HOMEBREW_NO_AUTO_UPDATE: '1',
  HOMEBREW_NO_ENV_HINTS: '1',
  NONINTERACTIVE: '1',
};
const readEnv = {
  ...quietEnv,
  HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1',
  HOMEBREW_NO_INSTALL_CLEANUP: '1',
  HOMEBREW_NO_INSTALL_UPGRADE: '1',
};
// Homebrew keeps dependents working and removes the old version of what it upgraded. The long
// period keeps its cleanup of every other package from running.
const upgradeEnv = {
  ...quietEnv,
  HOMEBREW_CLEANUP_PERIODIC_FULL_DAYS: '36500',
  HOMEBREW_NO_ASK: '1',
};

export function findBrew(): Brew | null {
  const mac = process.platform === 'darwin';
  const path = mac
    ? '/opt/homebrew/bin:/usr/local/bin'
    : `/home/linuxbrew/.linuxbrew/bin:${Bun.env.HOME}/.linuxbrew/bin`;
  const brew = Bun.which('brew', { PATH: path });
  if (!brew) {
    return null;
  }
  async function invoke(args: string[], env: Record<string, string>, signal?: AbortSignal) {
    const child = Bun.spawn([brew!, ...args], {
      cwd: '/',
      detached: Boolean(signal),
      env: { ...Bun.env, ...env },
      stderr: 'ignore',
      stdout: 'pipe',
    });
    // Brew may leave a descendant holding stdout. End the whole optional lookup.
    function stop() {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Already exited. */
      }
    }
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const [text, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return { ok: exit === 0, text: text.trim() };
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }
  return {
    async read(args, signal) {
      const { ok, text } = await invoke(args, readEnv, signal);
      return ok ? text : undefined;
    },
    report: async (args) => (await invoke(args, readEnv)).text,
    upgrade: async (args) => (await invoke(args, upgradeEnv)).ok,
  };
}

const offer = z.object({
  current_version: z.string().nullish(),
  name: z.string(),
  pinned: z.boolean().optional(),
  pinned_version: z.string().nullish(),
});
const reports = z.object({ casks: z.array(offer), formulae: z.array(offer) });
const artifact = z.object({ app: z.unknown().optional() });
const caskDetails = z.object({
  artifacts: z.array(artifact),
  auto_updates: z.boolean().nullish(),
  disabled: z.boolean().nullish(),
  outdated: z.boolean(),
  token: z.string(),
  version: z.string().nullish(),
});
const formulaDetails = z.object({
  disabled: z.boolean().nullish(),
  full_name: z.string(),
  outdated: z.boolean(),
});
const details = z.object({ casks: z.array(caskDetails), formulae: z.array(formulaDetails) });
function parse<T>(schema: z.ZodType<T>, text: string | undefined): T | undefined {
  if (!text) {
    return undefined;
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}
const lines = (text: string) => text.split(/\r?\n/u).filter(Boolean);
export const short = (name: string) => name.slice(name.lastIndexOf('/') + 1);
const now = () => new Date().toISOString();

// Brew reports full names and installed versions in mutually exclusive modes.
// Join on the short token only when the two lists agree exactly.
export async function installed(probe: Probe, kind: Kind) {
  if (kind === 'tap') {
    const taps = await probe.read(['tap']);
    return taps === undefined
      ? undefined
      : new Map(lines(taps).map((name) => [name, [] as string[]]));
  }
  const listed = new Map<string, string[]>();
  const names = await probe.read(['list', `--${kind}`, '--full-name']);
  // A fresh Linux prefix can list zero casks before a Caskroom exists.
  if (names === '') {
    return listed;
  }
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

function pinVersions(text: string | undefined) {
  const pins = new Map<string, string>();
  for (const line of lines(text ?? '')) {
    const [name, version] = line.split(/\s+/u);
    if (name && version) {
      pins.set(short(name), version);
    }
  }
  return pins;
}

// Keep optional metadata within one budget, leaving time to publish installed rows.
async function metadata(probe: Probe, ms: number, hasPackages: boolean) {
  const controller = new AbortController();
  // Agent cancellation terminates this worker. Include the detached lookup groups.
  function terminate() {
    controller.abort();
    process.exit(143);
  }
  process.once('SIGTERM', terminate);
  const limit = Promise.withResolvers<undefined>();
  const timer = setTimeout(
    () => {
      controller.abort();
      limit.resolve(undefined);
    },
    Math.max(0, ms),
  );
  async function query(...args: string[]) {
    if (controller.signal.aborted) {
      return undefined;
    }
    try {
      return await Promise.race([probe.read(args, controller.signal), limit.promise]);
    } catch {
      return undefined;
    }
  }
  try {
    const [formula, cask, raw] = await Promise.all([
      query('list', '--formula', '--pinned', '--versions'),
      query('list', '--cask', '--pinned', '--versions'),
      query('outdated', '--json=v2', '--greedy-auto-updates'),
    ]);
    const updates = parse(reports, raw);
    const checked = now();
    // An absent update proves nothing: Homebrew omits untrusted taps from the report. Greedy
    // mode also compares cask receipts, and a self-updated app may already be at the offer.
    const info =
      hasPackages && updates
        ? parse(details, await query('info', '--json=v2', '--installed'))
        : undefined;
    return {
      checked,
      info,
      pins: { cask: pinVersions(cask), formula: pinVersions(formula) },
      updates,
    };
  } finally {
    process.off('SIGTERM', terminate);
    clearTimeout(timer);
  }
}

export async function readBrew(
  groups: Group[],
  probe: Probe | null = findBrew(),
  lookupMs = 15000,
) {
  const started = performance.now();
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
  const { pins, updates, checked, info } = await metadata(
    probe,
    Math.min(lookupMs, 50000 - (performance.now() - started)),
    lists.some(({ kind, items }) => kind !== 'tap' && Boolean(items?.size)),
  );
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
      const pin = kind === 'tap' ? undefined : pins[kind].get(short(name));
      const detail = kind === 'cask' ? info?.casks.find((c) => c.token === short(name)) : undefined;
      const uncertain =
        kind === 'cask' &&
        (!detail?.version ||
          detail.version === 'latest' ||
          versions?.includes('latest') ||
          (match &&
            detail.auto_updates &&
            !detail.outdated &&
            detail.artifacts.some((a) => a.app)));
      const formula = info?.formulae.find((f) => f.full_name === name);
      const unreported = kind === 'formula' && !match && formula?.outdated !== false;
      // Homebrew never calls a disabled package outdated, whatever version exists.
      const disabled = kind !== 'tap' && Boolean((kind === 'cask' ? detail : formula)?.disabled);
      const known = applicable && updates && !uncertain && !unreported && !disabled;
      const availability = () => {
        if (!applicable) {
          return 'not-applicable' as const;
        }
        if (!known) {
          return 'unknown' as const;
        }
        return match ? ('available' as const) : ('current' as const);
      };
      const reason = () => {
        if (applicable && (match?.pinned || pin)) {
          return 'Homebrew pin';
        }
        return disabled ? 'Disabled by Homebrew, which no longer upgrades it.' : undefined;
      };
      return {
        candidate: known ? (match?.current_version ?? undefined) : undefined,
        installed: Boolean(versions),
        key: `${kind}:${name}`,
        kind,
        name,
        observedAt,
        offer: availability(),
        offerCheckedAt: known ? checked : undefined,
        pinned: applicable ? (match?.pinned_version ?? pin) : undefined,
        reason: reason(),
        selected: wanted.has(name),
        versions: versions ?? [],
      };
    });
  });
  if (lists.some((list) => !list.items)) {
    return { coverage: 'partial' as const, note: 'Incomplete Homebrew listing.', observedAt, rows };
  }
  return { coverage: 'complete' as const, observedAt, offers: Boolean(updates), rows };
}
