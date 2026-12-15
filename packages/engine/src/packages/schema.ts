import { z } from 'zod';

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
 * One declared mise tool, named as `mise ls` lists it. The name and the pin reach mise as
 * written; only the two spellings mise lists under another name are refused, since Handspike
 * could never match them to what is installed.
 */
export const miseItem = z
  .strictObject({
    manager: z.literal('mise'),
    name: z.string().max(512),
    state: z.enum(['present', 'absent']),
    version: z.string().max(256).optional(),
  })
  .superRefine((item, ctx) => {
    if (!oneArgument(item.name)) {
      ctx.addIssue({ code: 'custom', message: 'expected a mise tool name on one line' });
    } else if (item.name.startsWith('core:')) {
      ctx.addIssue({
        code: 'custom',
        message: `mise lists ${item.name} as ${item.name.slice('core:'.length)}; declare it without core:`,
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
    if (item.version !== undefined && item.state === 'absent') {
      ctx.addIssue({ code: 'custom', message: 'state: absent takes no version' });
    }
  });
export type MiseItem = z.infer<typeof miseItem>;

export const packageItem = z.discriminatedUnion('manager', [brewItem, miseItem]);
export type PackageItem = z.infer<typeof packageItem>;
export type PackageManager = PackageItem['manager'];

/** The official tap a short name means for each kind; `homebrew/core/x` is the formula `x`. */
const officialTap = { formula: 'homebrew/core/', cask: 'homebrew/cask/', tap: undefined };

export const canonicalPackageName = (kind: BrewItem['kind'], name: string) => {
  // Tap.fetch strips the repository prefix from both taps and qualified names.
  const lower = name.toLowerCase().replace(/^([^/]+)\/(?:home|linux)brew-(?=[^/])/u, '$1/');
  const tap = officialTap[kind];
  return tap !== undefined && lower.startsWith(tap) ? lower.slice(tap.length) : lower;
};

/**
 * The identity of an item: `brew:<kind>:<name>` with Homebrew's canonical name, or
 * `mise:<name>` with the name exactly as mise lists it.
 */
export function packageKey(
  item: Pick<BrewItem, 'manager' | 'kind' | 'name'> | Pick<MiseItem, 'manager' | 'name'>,
) {
  if (item.manager === 'mise') {
    return `mise:${item.name}`;
  }
  return [item.manager, item.kind, canonicalPackageName(item.kind, item.name)].join(':');
}

/**
 * The package selection the Hub sends in a capture scope. `items` holds Homebrew items only: an
 * Agent from before mise parses them with a Homebrew-only schema, and drops the `mise` field it
 * does not know, so it keeps capturing Homebrew under the same selection digest (ADR-0040).
 */
export const packageScope = z.object({
  inventory: z.boolean(),
  items: z.array(brewItem),
  mise: z.array(miseItem).optional(),
});
export type PackageScope = z.infer<typeof packageScope>;

/** Declarations of either manager, as the layers compose them or as a scope carries them. */
type Selected = {
  inventory?: boolean | undefined;
  items?: readonly PackageItem[] | undefined;
  mise?: readonly MiseItem[] | undefined;
};

/** Every item a selection or a composition declares, of both managers. */
export function selectedItems(config?: Selected): PackageItem[] {
  return [...(config?.items ?? []), ...(config?.mise ?? [])];
}

/**
 * The capture scope's selection, with each manager's items in its own field. `mise` is left out
 * when nothing declares a mise tool, so the selection reads as it did before mise.
 */
export function packageSelection(config?: Selected): PackageScope {
  const items = selectedItems(config);
  const mise = items.filter((item) => item.manager === 'mise');
  return {
    inventory: config?.inventory ?? true,
    items: items.filter((item) => item.manager === 'brew'),
    ...(mise.length ? { mise } : {}),
  };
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

/** One installed mise tool. `outdated` is present only for a tool a global mise file asks for. */
const miseRow = z.object({
  manager: z.literal('mise'),
  name: z.string().min(1),
  versions: z.array(z.string()),
  reason: z.enum(['direct', 'unknown']),
  outdated: z.boolean().optional(),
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
 * The package state the Hub reports. The Homebrew fields stay where a reader from before mise
 * finds them; mise sits in its own field, which such a reader drops.
 */
export const packageState = z.object({
  installed: z.boolean(),
  writable: z.boolean(),
  otherOwner: z.boolean(),
  rows: z.array(packageRow),
  mise: miseState.optional(),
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

/**
 * The package capture source's data. The Homebrew fields keep the shape an Agent from before mise
 * reports; a Hub reading such an observation finds no `mise`, and treats mise as not observed.
 */
export const packageObservation = packageState.extend({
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
});
export type PackageObservation = z.infer<typeof packageObservation>;
