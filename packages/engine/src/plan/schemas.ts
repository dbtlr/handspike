import { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { harnessNames } from '../fleet/schema.js';

/** The shape of each composed layer document. Validated after merging, so a fault names the document. */

export const packagesSchema = z.strictObject({
  brew: z
    .strictObject({
      /** `url` is for a tap whose repo is not named `homebrew-<name>`; brew clones it from there. */
      taps: z.array(z.strictObject({ name: z.string(), url: z.string().optional() })).default([]),
      formulae: z.array(z.string()).default([]),
      /** Casks that are not apps, such as fonts. Casks that install an app are declared in apps.yaml. */
      casks: z.array(z.string()).default([]),
    })
    .default({ taps: [], formulae: [], casks: [] }),
  apt: z.array(z.string()).default([]),
});

/** `tools` and `settings` of the owned global mise config. Settings use mise's own keys (`mise settings`). */
export const miseSchema = z.strictObject({
  tools: z.record(z.string(), z.string()).default({}),
  settings: z.record(z.string(), z.unknown()).default({}),
});

export const appsSchema = z.strictObject({
  casks: z.array(z.strictObject({ name: z.string(), cask: z.string() })).default([]),
  appStore: z
    .array(z.strictObject({ name: z.string(), bundleId: z.string(), id: z.number().optional() }))
    .default([]),
  manual: z.array(z.string()).default([]),
  system: z.array(z.string()).default([]),
  external: z.array(z.strictObject({ name: z.string(), managedBy: z.string() })).default([]),
});

/**
 * A path the Fleet configuration declares, absolute or home-relative, as `declaredPath` gives it
 * (ADR-0034): a relative path, or one with a `..` part, fails when the configuration is read.
 */
const declaredPathSchema = z.string().transform((path, ctx) => {
  try {
    return declaredPath(path);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      message: error instanceof Error ? error.message : String(error),
    });
    return z.NEVER;
  }
});

export const workspacesSchema = z.strictObject({
  root: declaredPathSchema.default('~/workspaces'),
  repos: z
    .array(
      z.strictObject({
        name: z.string(),
        remote: z.string().nullable().default(null),
        /** Checked out when cloning. An existing clone's branch is never switched. */
        branch: z.string().optional(),
        /** Trust the workspace's mise config, letting it set env and run hooks and tasks (ADR-0022). */
        trust: z.boolean().default(true),
        /** Add the workspace as a T3 Code project on hosts with the t3 CLI. handspike never removes or renames one. */
        t3: z.boolean().default(true),
      }),
    )
    .default([]),
});

export const visibilities = ['private', 'internal', 'public'] as const;

/** GitHub owners `handspike workspace new` may create repos under (ADR-0025). */
export const repositoriesSchema = z.strictObject({
  /** The owner used when none is given. Absent means `none`: no GitHub repo. */
  default: z.string().optional(),
  owners: z
    .array(
      z.strictObject({
        name: z.string(),
        /** The repo name for a workspace name: `{user}-{name}`, where `{user}` is the gh login. Absent keeps the name. */
        naming: z.string().optional(),
        visibility: z.enum(visibilities).default('private'),
        /** Values for the org's repo custom properties; each is the default for its question. */
        properties: z.record(z.string(), z.union([z.string(), z.boolean()])).default({}),
      }),
    )
    .default([]),
});

/** Copier templates `handspike workspace new` renders (ADR-0025). Sources are paths in this repo. */
export const templatesSchema = z.strictObject({
  /** Rendered into every new workspace, before the stack template. */
  common: z.strictObject({ source: z.string() }).optional(),
  /** Stack templates; `--template <name>` picks one. */
  templates: z
    .array(
      z.strictObject({ name: z.string(), source: z.string(), description: z.string().optional() }),
    )
    .default([]),
});

export const harnessPluginsSchema = z.strictObject({
  marketplaces: z.record(z.string(), z.unknown()).default({}),
  plugins: z.record(z.string(), z.unknown()).default({}),
});

/** Skills installed with the skills CLI. `harnesses` limits a skill to some of the host's harnesses. */
export const skillsSchema = z.strictObject({
  install: z
    .array(
      z.strictObject({
        name: z.string(),
        source: z.string(),
        harnesses: z.array(z.enum(harnessNames)).optional(),
      }),
    )
    .default([]),
});

export const looseRecord = z.record(z.string(), z.unknown());

/** Validates one composed document, defaulting an absent one to the schema's empty value. */
export function document<Schema extends z.ZodType>(
  data: Record<string, unknown>,
  key: string,
  schema: Schema,
): z.output<Schema> {
  const parsed = schema.safeParse(data[key] ?? {});
  if (!parsed.success) {
    throw new InvalidFleetFileError(
      `layers/*/${key}.yaml`,
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return parsed.data;
}
