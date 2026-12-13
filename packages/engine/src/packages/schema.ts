import { z } from 'zod';

const component = /^[A-Za-z0-9_+][A-Za-z0-9_+.@-]*$/u;

export const packageItem = z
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
export type PackageItem = z.infer<typeof packageItem>;

/** The official tap a short name means for each kind; `homebrew/core/x` is the formula `x`. */
const officialTap = { formula: 'homebrew/core/', cask: 'homebrew/cask/', tap: undefined };

export const canonicalPackageName = (kind: PackageItem['kind'], name: string) => {
  // Tap.fetch strips the repository prefix from both taps and qualified names.
  const lower = name.toLowerCase().replace(/^([^/]+)\/(?:home|linux)brew-(?=[^/])/u, '$1/');
  const tap = officialTap[kind];
  return tap !== undefined && lower.startsWith(tap) ? lower.slice(tap.length) : lower;
};

export function packageKey(item: Pick<PackageItem, 'manager' | 'kind' | 'name'>) {
  return [item.manager, item.kind, canonicalPackageName(item.kind, item.name)].join(':');
}

export const packageScope = z.object({
  inventory: z.boolean(),
  items: z.array(packageItem),
});
export type PackageScope = z.infer<typeof packageScope>;

export function packageSelection(config?: PackageScope): PackageScope {
  return { inventory: config?.inventory ?? true, items: config?.items ?? [] };
}

const packageRow = z.object({
  manager: z.literal('brew'),
  kind: z.enum(['formula', 'cask', 'tap']),
  name: z.string().min(1),
  versions: z.array(z.string()),
  reason: z.enum(['direct', 'dependency', 'unknown']),
  outdated: z.boolean(),
  declared: z.boolean(),
  installedByHandspike: z.boolean(),
});

export const packageState = z.object({
  installed: z.boolean(),
  writable: z.boolean(),
  otherOwner: z.boolean(),
  rows: z.array(packageRow),
});

export const packageObservation = packageState.extend({
  selection: z.string().regex(/^[a-f0-9]{64}$/u),
  checks: z.array(
    z.object({
      item: packageItem,
      versions: z.array(z.string()),
      installedByHandspike: z.boolean(),
    }),
  ),
  markers: z.array(z.string()),
});
export type PackageObservation = z.infer<typeof packageObservation>;
