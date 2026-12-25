import { z } from 'zod';

import { comparisons, debianRelease, numericRelease, shortMise } from './versions.js';

export const miseOptions = z.strictObject({
  minimumReleaseAge: z.string().regex(/^\d{1,8}(?:s|m|h|d|w|y)$/u),
});
const component = /^[A-Za-z0-9_+][A-Za-z0-9_+.@-]*$/u;

/** One declared Homebrew formula, cask, or tap. */
export const brewItem = z
  .strictObject({
    manager: z.literal('brew'),
    kind: z.enum(['formula', 'cask', 'tap']),
    name: z.string().min(1).max(512),
    state: z.enum(['present', 'absent']),
    version: z.literal('latest').optional(),
    greedy: z.boolean(),
  })
  .superRefine((item, ctx) => {
    const parts = item.name.split('/');
    if (
      !parts.every((part) => component.test(part)) ||
      !(item.kind === 'tap' ? parts.length === 2 : parts.length === 1 || parts.length === 3)
    ) {
      ctx.addIssue({ code: 'custom', message: 'expected a Homebrew name or owner/repository tap' });
    }
    if (item.version && (item.kind === 'tap' || item.state === 'absent')) {
      ctx.addIssue({ code: 'custom', message: 'only present formulae and casks support latest' });
    }
    if (item.greedy && item.kind !== 'cask') {
      ctx.addIssue({ code: 'custom', message: 'greedy requires a cask' });
    }
  });
export type BrewItem = z.infer<typeof brewItem>;

/** A value mise receives as one argument: not empty, and holding no NUL and no line break. */
const oneArgument = (value: string) => value !== '' && !/[\0\r\n]/u.test(value);

/**
 * One declared mise tool, named as `mise ls` lists it. Version constraints belong to the
 * version field. Embedding one in the name would let it compete with the selected release.
 */
export const miseItem = z
  .strictObject({
    manager: z.literal('mise'),
    name: z.string().max(512),
    state: z.enum(['present', 'absent']),
    version: z.string().max(256).optional(),
    options: miseOptions.optional(),
  })
  .superRefine((item, ctx) => {
    if (!oneArgument(item.name)) {
      ctx.addIssue({ code: 'custom', message: 'expected a mise tool name on one line' });
    } else if (item.name.startsWith('core:')) {
      ctx.addIssue({
        code: 'custom',
        message: `mise lists ${item.name} as ${item.name.slice('core:'.length)}; declare it without core:`,
      });
    } else if (item.name.startsWith('-') || /[^:]@/u.test(item.name)) {
      ctx.addIssue({
        code: 'custom',
        message: 'expected a mise tool name without a flag or version, put the selector in version',
      });
    } else if (item.name.includes('[')) {
      ctx.addIssue({
        code: 'custom',
        message: `mise lists ${item.name} without its tool options; declare a tool without options in brackets`,
      });
    }
    if (item.version !== undefined && !oneArgument(item.version)) {
      ctx.addIssue({ code: 'custom', message: 'expected a mise version on one line' });
    }
    if (
      item.version &&
      /[<>=|\s]/u.test(item.version) &&
      !comparisons(item.version, numericRelease)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'expected a numeric comparison range such as >=18 <19',
      });
    }
    if (item.options && item.state === 'absent') {
      ctx.addIssue({ code: 'custom', message: 'state: absent takes no options' });
    }
    if (item.version !== undefined && item.state === 'absent') {
      ctx.addIssue({ code: 'custom', message: 'state: absent takes no version' });
    }
  });
export type MiseItem = z.infer<typeof miseItem>;

/** A Debian binary package name, as policy allows it, with an optional `:<architecture>`. */
const aptName = /^[a-z0-9][a-z0-9+.-]+(?::[a-z0-9][a-z0-9-]*)?$/u;

/** Architecture qualifiers that name no one architecture, so they never match what dpkg lists. */
const aptPseudoArchitectures = new Set(['any', 'native', 'all']);

const aptVersion = z
  .string()
  .max(256)
  .refine(
    (v) => v === 'latest' || debianRelease(v) || comparisons(v, debianRelease) !== undefined,
    'expected latest, an exact Debian version or a comparison range',
  );

/**
 * One declared apt package, named as `dpkg-query` lists it. A bare name means the package for the
 * Node's native architecture, or the architecture-independent one; `name:arch` names a foreign one.
 * Version comparisons use Debian ordering.
 */
export const aptItem = z
  .strictObject({
    manager: z.literal('apt'),
    name: z.string().max(512),
    state: z.enum(['present', 'absent']),
    version: aptVersion.optional(),
  })
  .superRefine((item, ctx) => {
    if (!aptName.test(item.name)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'expected a Debian package name, such as curl, or a name and architecture, such as libc6:i386',
      });
    } else if (aptPseudoArchitectures.has(item.name.split(':')[1] ?? '')) {
      ctx.addIssue({
        code: 'custom',
        message: `${item.name} names no one architecture; a bare name means the native or architecture-independent package`,
      });
    }
    if (item.version !== undefined && item.state === 'absent') {
      ctx.addIssue({
        code: 'custom',
        message: 'only a present apt item supports latest, a pin or a range',
      });
    }
  });
export type AptItem = z.infer<typeof aptItem>;

const aptPeerName = z
  .string()
  .max(512)
  .regex(aptName)
  .refine((name) => !aptPseudoArchitectures.has(name.split(':')[1] ?? ''));

/**
 * What a change of one apt package may do to another declared one: move it to a version `within`
 * its range or `latest`, or, without `within`, neither move nor install it.
 */
export const aptPeer = z.strictObject({ name: aptPeerName, within: aptVersion.optional() });
export type AptPeer = z.infer<typeof aptPeer>;

/**
 * The Hub supplies the other pinned names, and the permission of other declared packages. They
 * constrain a transaction, never a declaration.
 */
export const aptOperation = aptItem.safeExtend({
  aptPins: z.array(aptPeerName).optional(),
  aptPeers: z.array(aptPeer).optional(),
});
export type AptOperation = z.infer<typeof aptOperation>;

export const packageItem = z.discriminatedUnion('manager', [brewItem, miseItem, aptItem]);
export type PackageItem = z.infer<typeof packageItem>;
export type PackageManager = PackageItem['manager'];

export function canAutoUpdate(item: PackageItem) {
  const { version } = item;
  if (!version || item.state !== 'present') {
    return false;
  }
  if (version === 'latest' || (item.manager === 'mise' && shortMise(version))) {
    return true;
  }
  const terms = comparisons(version, item.manager === 'apt' ? debianRelease : numericRelease);
  return terms !== undefined && terms.every(({ op }) => op !== '=');
}

/** The official tap a short name means for each kind; `homebrew/core/x` is the formula `x`. */
const officialTap = { formula: 'homebrew/core/', cask: 'homebrew/cask/', tap: undefined };

export const canonicalPackageName = (kind: BrewItem['kind'], name: string) => {
  // Tap.fetch strips the repository prefix from both taps and qualified names.
  const lower = name.toLowerCase().replace(/^([^/]+)\/(?:home|linux)brew-(?=[^/])/u, '$1/');
  const tap = officialTap[kind];
  return tap !== undefined && lower.startsWith(tap) ? lower.slice(tap.length) : lower;
};

/**
 * The identity of an item: `brew:<kind>:<name>` with Homebrew's canonical name, `mise:<name>` with
 * the name exactly as mise lists it, or `apt:<name>` with the name as declared.
 */
export function packageKey(
  item:
    | Pick<BrewItem, 'manager' | 'kind' | 'name'>
    | Pick<MiseItem, 'manager' | 'name'>
    | Pick<AptItem, 'manager' | 'name'>,
) {
  if (item.manager === 'mise' || item.manager === 'apt') {
    return `${item.manager}:${item.name}`;
  }
  return [item.manager, item.kind, canonicalPackageName(item.kind, item.name)].join(':');
}

// These packages can change the route even when a recipe omits the marker.
// Share the list with the Agent so a policy saved by an older release cannot bypass review.
const networkPackages = new Set([
  'apt:firewalld',
  'apt:iptables',
  'apt:iptables-persistent',
  'apt:netfilter-persistent',
  'apt:nftables',
  'apt:openconnect',
  'apt:openvpn',
  'apt:strongswan',
  'apt:tailscale',
  'apt:ufw',
  'apt:wireguard',
  'apt:wireguard-tools',
  'brew:formula:openconnect',
  'brew:formula:openvpn',
  'brew:formula:strongswan',
  'brew:formula:tailscale',
  'brew:formula:wireguard-go',
  'brew:formula:wireguard-tools',
  'brew:cask:little-snitch',
  'brew:cask:lulu',
  'brew:cask:mullvad-vpn',
  'brew:cask:tailscale',
  'brew:cask:tailscale-app',
  'brew:cask:tunnelblick',
]);

export function networkPackage(item: PackageItem): boolean {
  const key = item.manager === 'apt' ? `apt:${item.name.split(':', 1)[0]}` : packageKey(item);
  return networkPackages.has(key);
}

/**
 * The package selection the Hub sends in a capture scope. `items` holds Homebrew items only: an
 * Agent from before mise parses them with a Homebrew-only schema, and drops the `mise` and `apt`
 * fields it does not know, so it keeps capturing Homebrew under the same selection digest.
 * An Agent from before apt drops `apt` the same way.
 */
export const packageScope = z.object({
  inventory: z.boolean(),
  items: z.array(brewItem),
  mise: z.array(miseItem).optional(),
  apt: z.array(aptItem).optional(),
  // Older Agents validate each item strictly. Move a whole selection they cannot
  // read to an additive field, so their empty selection never matches its digest.
  aptRules: z.array(aptItem).optional(),
  miseRules: z.array(miseItem).optional(),
});
export type PackageScope = z.infer<typeof packageScope>;

/** Declarations of every manager, as the layers compose them or as a scope carries them. */
type Selected = {
  inventory?: boolean | undefined;
  items?:
    | readonly (PackageItem & {
        changesNetwork?: boolean | undefined;
        autoUpdate?: boolean | undefined;
      })[]
    | undefined;
  mise?: readonly MiseItem[] | undefined;
  apt?: readonly AptItem[] | undefined;
  aptRules?: readonly AptItem[] | undefined;
  miseRules?: readonly MiseItem[] | undefined;
};

/** Every item a selection or a composition declares, of every manager. */
export function selectedItems(config?: Selected): PackageItem[] {
  return [
    ...(config?.items ?? []).map(
      ({ autoUpdate: _permission, changesNetwork: _network, ...item }) => item,
    ),
    ...(config?.miseRules ?? config?.mise ?? []),
    ...(config?.aptRules ?? config?.apt ?? []),
  ];
}

/**
 * The capture scope's selection, with each manager's items in its own field. `mise` and `apt` are
 * left out when nothing declares one of their items, so the selection reads as it did before them.
 */
export function packageSelection(config?: Selected): PackageScope {
  const items = selectedItems(config);
  const mise = items.filter((item) => item.manager === 'mise');
  const apt = items.filter((item) => item.manager === 'apt');
  return {
    inventory: config?.inventory ?? true,
    items: items.filter((item) => item.manager === 'brew'),
    ...(mise.some((item) => item.options) ? { miseRules: mise } : mise.length ? { mise } : {}),
    ...(apt.some((item) => item.version && item.version !== 'latest')
      ? { aptRules: apt }
      : apt.length
        ? { apt }
        : {}),
  };
}

export const packageUpdate = z.discriminatedUnion('status', [
  z.object({ status: z.literal('current') }),
  z.object({ status: z.literal('eligible'), target: z.string().optional() }),
  z.object({ status: z.enum(['held', 'unknown']), reason: z.string() }),
]);
export type PackageUpdate = z.infer<typeof packageUpdate>;

const packageRow = z.object({
  manager: z.literal('brew'),
  kind: z.enum(['formula', 'cask', 'tap']),
  name: z.string().min(1),
  versions: z.array(z.string()),
  reason: z.enum(['direct', 'dependency', 'unknown']),
  outdated: z.boolean(),
  candidate: z.string().optional(),
  update: packageUpdate.optional(),
  declared: z.boolean(),
  installedByHandspike: z.boolean(),
});

/** One installed mise tool. Availability is optional when the lookup is inconclusive. */
const miseRow = z.object({
  manager: z.literal('mise'),
  name: z.string().min(1),
  versions: z.array(z.string()),
  reason: z.enum(['direct', 'unknown']),
  outdated: z.boolean().optional(),
  candidate: z.string().optional(),
  update: packageUpdate.optional(),
  declared: z.boolean(),
  installedByHandspike: z.boolean(),
});

/** What the Hub reports of mise: whether it is in a known folder, writable, and its tools. */
const miseState = z.object({
  installed: z.boolean(),
  writable: z.boolean(),
  rows: z.array(miseRow),
});

/**
 * One Debian package dpkg lists as present, an unfinished one too. `name` is bare for the native architecture or `all`, else
 * `name:arch`, as apt prints it. `outdated` is absent when the Node has no package index.
 */
const aptRow = z.object({
  manager: z.literal('apt'),
  name: z.string().min(1),
  architecture: z.string().min(1),
  versions: z.array(z.string()),
  reason: z.enum(['direct', 'dependency', 'unknown']),
  outdated: z.boolean().optional(),
  /** `apt-mark hold` keeps the package as it is. */
  held: z.boolean(),
  candidate: z.string().optional(),
  update: packageUpdate.optional(),
  declared: z.boolean(),
  installedByHandspike: z.boolean(),
});

/**
 * One package dpkg lists in a state between installed and removed, such as `half-configured`. It
 * meets no declaration, and any apt command first tries to finish it.
 */
const aptUnfinished = z.object({
  name: z.string().min(1),
  architecture: z.string().min(1),
  version: z.string(),
  state: z.string().min(1),
  /** dpkg does nothing with the package until it is unpacked again. */
  reinstall: z.literal(true).optional(),
});
export type AptUnfinished = z.infer<typeof aptUnfinished>;

/**
 * What the Hub reports of apt: whether its tools are in `/usr/bin`, when its package index was
 * last refreshed (null when the Node has none), whether dpkg reports an interrupted run, the
 * packages dpkg lists as present, and again each of them that it has not finished with, whatever
 * the inventory leaves out. An Agent from before that check leaves `unfinished` out.
 */
const aptState = z.object({
  installed: z.boolean(),
  refreshedAt: z.string().nullable(),
  interrupted: z.boolean(),
  rows: z.array(aptRow),
  unfinished: z.array(aptUnfinished).optional(),
});

/**
 * The package state the Hub reports. The Homebrew fields stay where a reader from before mise
 * finds them; mise and apt sit in their own fields, which such a reader drops.
 */
export const packageState = z.object({
  installed: z.boolean(),
  writable: z.boolean(),
  otherOwner: z.boolean(),
  rows: z.array(packageRow),
  mise: miseState.optional(),
  apt: aptState.optional(),
});

const selectionDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);

/** What mise's global configuration says about one declared tool. Paths are home-relative. */
export const miseTool = z.object({
  name: z.string().min(1),
  /** The global mise files that ask for the tool, in the order `mise config ls` gives them. */
  files: z.array(z.string()),
  /** The file whose entry mise resolves for the tool, or null when no entry resolves. */
  source: z.string().nullable(),
  /** What `handspike.toml` asks for, when its entry is the one mise resolves; else null. */
  requested: z.string().nullable(),
  /** The entry of `handspike.toml` resolves to an installed version. */
  met: z.boolean(),
  resolved: z.string().optional(),
  /** The installed versions of the tool that `mise prune` would remove. */
  prunable: z.array(z.string()),
});
export type MiseTool = z.infer<typeof miseTool>;

const miseObservation = miseState.extend({
  selection: selectionDigestSchema,
  tools: z.array(miseTool),
  checks: z.array(
    z.object({ item: miseItem, versions: z.array(z.string()), installedByHandspike: z.boolean() }),
  ),
  markers: z.array(z.string()),
});
export type MiseObservation = z.infer<typeof miseObservation>;

const aptObservation = aptState.extend({
  /** dpkg's architecture, including when no declared package is installed. */
  native: z.string().min(1).optional(),
  selection: selectionDigestSchema,
  /** Every watched package `apt-mark hold` keeps, installed or not. */
  held: z.array(z.object({ name: z.string(), architecture: z.string() })),
  /**
   * For each `state: absent` item whose package is installed, the other packages apt would remove
   * with it, or null when apt refuses to plan the removal.
   */
  removals: z.array(z.object({ name: z.string(), others: z.array(z.string()).nullable() })),
  checks: z.array(
    z.object({ item: aptItem, versions: z.array(z.string()), installedByHandspike: z.boolean() }),
  ),
  markers: z.array(z.string()),
});
export type AptObservation = z.infer<typeof aptObservation>;

/**
 * The package capture source's data. The Homebrew fields keep the shape an Agent from before mise
 * reports; a Hub reading such an observation finds no `mise`, and treats mise as not observed.
 * An Agent from before apt reports no `apt`, and apt is then not observed.
 */
export const packageObservation = packageState.extend({
  updatePolicy: selectionDigestSchema.optional(),
  needsSudo: z.array(z.string().startsWith('packages.item:')).optional(),
  selection: selectionDigestSchema,
  checks: z.array(
    z.object({
      item: brewItem,
      versions: z.array(z.string()),
      installedByHandspike: z.boolean(),
    }),
  ),
  markers: z.array(z.string()),
  mise: miseObservation.optional(),
  apt: aptObservation.optional(),
});
export type PackageObservation = z.infer<typeof packageObservation>;
