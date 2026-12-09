import { z } from 'zod';

import { homeRelative, isTable } from '../capture/home.js';
import { redacted, redactValue, secretForms } from '../capture/redact.js';
import { resolvePath } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import { harnessNames } from '../fleet/schema.js';
import type { Drift, Formula, FormulaContext } from '../formula/formula.js';
import type { CliArgs, CliSection, EntryStore, HarnessAdapter } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import { readSettingsFile, sameValue, valueAt } from './settings.js';

type Json = Record<string, unknown>;

const entryInputs = z.strictObject({
  harness: z.enum(harnessNames),
  section: z.enum(['marketplaces', 'plugins', 'mcpServers']),
  /** The entry's name in the section: a marketplace's, a plugin id such as `p@m`, an MCP server's. */
  key: z.string().min(1),
  /** What the entry must hold: every declared leaf must match; keys the harness adds itself are ignored. */
  declared: z.json(),
  /** The harness CLI's arguments that add the entry, as declared: nothing in them is rewritten. */
  add: z.array(z.string()).min(1),
  /** The harness CLI's arguments that remove the entry, when its CLI can: an entry that differs is removed, then added. */
  remove: z.array(z.string()).min(1).optional(),
});

export type EntryInputs = z.infer<typeof entryInputs>;

/** The recorded form of an entry (ADR-0032): what it must hold, with every secret as its fingerprint. */
const entryRecorded = entryInputs.omit({ add: true, remove: true });

/** What the harness's own file holds under the key: nothing, or the live entry, unredacted. */
export type EntryFound = { present: false } | { present: true; value: unknown };

const labels: Record<CliSection, string> = {
  marketplaces: 'marketplace',
  plugins: 'plugin',
  mcpServers: 'MCP server',
};

function adapterOf(name: EntryInputs['harness']): HarnessAdapter {
  const adapter = adapters.find((a) => a.name === name);
  if (adapter === undefined) {
    throw new Error(`no harness adapter is named ${name}`);
  }
  return adapter;
}

/**
 * Every declared leaf as a path, so a declared key is enforced and its siblings are left alone:
 * hq's shared-file rule, which ADR-0013 replaces (see docs/decisions/README.md).
 */
export function leaves(value: unknown, prefix: string[] = []): [string[], unknown][] {
  if (isTable(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([k, v]) => leaves(v, [...prefix, k]));
  }
  return prefix.length === 0 ? [] : [[prefix, value]];
}

/** True when every declared leaf holds its declared value; keys the harness adds itself are ignored. */
export function declaredMatches(declared: unknown, current: unknown): boolean {
  if (!isTable(declared)) {
    return sameValue(declared, current);
  }
  // A leaf the entry lacks reads as null, as a declared null does.
  return leaves(declared).every(([path, value]) => {
    const live = isTable(current) ? valueAt(current, path) : { present: false as const };
    return sameValue(live.present ? live.value : null, value);
  });
}

/** One section as the harness's file holds it, or why it is not a shape the formula knows. */
type Section = { ok: true; entries: Json } | { ok: false; reason: string; findings: unknown };

/** Reads every section the adapter has a store for: each file once, live and unredacted. */
async function readStores(
  ctx: FormulaContext,
  adapter: HarnessAdapter,
): Promise<Map<string, Section>> {
  const files = new Map<string, Awaited<ReturnType<typeof readSettingsFile>>>();
  const sections = new Map<string, Section>();
  for (const [section, store] of Object.entries(adapter.entryStores) as [
    CliSection,
    EntryStore,
  ][]) {
    // The harness's CLI writes this file, not handspike, so a link there is read through: a link
    // to a file reads as the file; one to nothing or to a folder stays a shape it does not know.
    const path = await ctx.executor.physicalPath(resolvePath(ctx.executor, store.file), {
      follow: true,
    });
    const key = `${path}:${store.format}`;
    if (!files.has(key)) {
      files.set(key, await readSettingsFile(ctx.executor, path, store.format));
    }
    const read = files.get(key)!;
    if (!read.ok) {
      sections.set(section, read);
      continue;
    }
    const table = valueAt(read.data, store.at);
    if (!table.present) {
      sections.set(section, { ok: true, entries: {} });
    } else if (!isTable(table.value)) {
      sections.set(section, {
        ok: false,
        reason: `${store.file} holds ${store.at.join('.') || 'its entries'}, which is not a table of ${labels[section]}s`,
        findings: { path: store.file, at: store.at },
      });
    } else {
      const entries =
        store.entry === undefined
          ? table.value
          : Object.fromEntries(Object.entries(table.value).map(([k, v]) => [k, store.entry!(v)]));
      sections.set(section, { ok: true, entries });
    }
  }
  return sections;
}

/** The program and the arguments that run the harness CLI: through `mise exec` when mise installed it. */
function command(adapter: HarnessAdapter, args: readonly string[]): [string, string[]] {
  const launcher = adapter.install.via === 'mise' ? ['mise', 'exec', '--'] : [];
  const [program, ...rest] = [...launcher, adapter.cli.program];
  return [program, [...rest, ...args]];
}

/** The arguments of the harness CLI that add an entry as declared, or why the declaration cannot become them. */
export function addArgs(
  adapter: HarnessAdapter,
  section: CliSection,
  key: string,
  declared: unknown,
): CliArgs {
  return section === 'marketplaces'
    ? adapter.cli.addMarketplace(key, declared)
    : section === 'plugins'
      ? adapter.cli.installPlugin(key, declared)
      : adapter.cli.addMcp(key, declared);
}

/**
 * The inputs of the operation for one entry: its declaration, and the harness CLI's arguments as
 * the harness's adapter builds them from it, to add the entry and, for an MCP server, to remove
 * it. The declaration reaches the CLI as written; what the CLI makes of a value, a `~/` path
 * included, is the CLI's to decide. Or why the declaration cannot become arguments.
 */
export function entryInputsFor(
  adapter: HarnessAdapter,
  section: CliSection,
  key: string,
  declared: EntryInputs['declared'],
): EntryInputs | { error: string } {
  const add = addArgs(adapter, section, key, declared);
  if (!Array.isArray(add)) {
    return add;
  }
  return {
    harness: adapter.name,
    section,
    key,
    declared,
    add: [...add],
    ...(section === 'mcpServers' ? { remove: [...adapter.cli.removeMcp(key)] } : {}),
  };
}

/**
 * What in the inputs a harness CLI would read as an option, because an adapter places it among the
 * CLI's own options: the entry's name, a name inside the declaration (an env variable's, a
 * header's), or one of the declaration's own string fields other than `command`, which with its
 * `args` follows the CLI's `--`. Named for the reason; undefined when there is none.
 */
function optionShaped(inputs: EntryInputs): string | undefined {
  const dashed = (text: string): boolean => text.startsWith('-');
  if (dashed(inputs.key)) {
    return `the name ${inputs.key}`;
  }
  const names = (value: unknown): string[] =>
    isTable(value) ? Object.entries(value).flatMap(([k, v]) => [k, ...names(v)]) : [];
  const name = names(inputs.declared).find(dashed);
  if (name !== undefined) {
    return `the name ${name}`;
  }
  const field = isTable(inputs.declared)
    ? Object.entries(inputs.declared).find(
        ([k, v]) => k !== 'command' && typeof v === 'string' && dashed(v),
      )
    : undefined;
  return field === undefined ? undefined : `the ${field[0]}`;
}

/**
 * Runs the harness CLI. An error it prints has every secret of the live entry removed, since the
 * run removes only the declared ones (ADR-0028).
 */
async function runCli(
  ctx: FormulaContext,
  adapter: HarnessAdapter,
  args: readonly string[],
  live: unknown,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const [program, full] = command(adapter, args);
  const result = await ctx.executor.run(program, full, { cwd: ctx.executor.home });
  if (result === undefined) {
    return { ok: false, detail: `${adapter.cli.program} is not installed` };
  }
  if (result.code === 0) {
    return { ok: true };
  }
  let error = errorLines(result);
  for (const secret of secretsOf(live)) {
    error = error.split(secret).join(redacted(secret));
  }
  return { ok: false, detail: `${adapter.cli.program} ${args.slice(0, 2).join(' ')}: ${error}` };
}

/**
 * The strings of a value that capture's redaction would hide, in every form a program may print
 * them (`secretForms`), the longest first.
 */
function secretsOf(value: unknown): string[] {
  const found: string[] = [];
  const walk = (live: unknown, shown: unknown): void => {
    if (typeof live === 'string' && live !== shown) {
      found.push(...secretForms(live));
    } else if (live !== null && typeof live === 'object') {
      for (const [k, v] of Object.entries(live)) {
        walk(v, isTable(shown) || Array.isArray(shown) ? (shown as Json)[k] : undefined);
      }
    }
  };
  walk(value, redactValue(value));
  return [...new Set(found)].filter((v) => v.length >= 4).toSorted((a, b) => b.length - a.length);
}

/**
 * One marketplace, plugin, or MCP server of a harness, added with the harness's own CLI (ADR-0017,
 * ADR-0018). The probe reads the entry from the file the CLI keeps it in, live and unredacted, so a
 * secret that already holds is seen to hold. It holds when the entry is there and every declared
 * leaf matches, both compared in the captured `~/` form (ADR-0039). Apply runs the harness CLI with the arguments the operation carries,
 * which the planner built from the declaration through the adapter's own `cli` (`entryInputsFor`);
 * nothing in them is rewritten, so what the CLI stores for a value is the CLI's to decide. An
 * entry that differs is removed, then added, when the operation carries the arguments that remove
 * it, as it does for an MCP server; a marketplace or plugin that differs is not changed. The
 * file or files the CLI writes are backed up first, through a link to what it leads to. A
 * declaration is hidden by its keys' names, and a secret of the live entry is removed from what the
 * CLI prints.
 */
export const harnessEntry: Formula<EntryInputs, EntryFound> = {
  name: 'harness.entry',
  version: 2,
  privilege: 'user',
  inputs: entryInputs,
  subject: (inputs) => `${inputs.harness}/${inputs.section}/${inputs.key}`,
  describe: (inputs) => `${inputs.harness}: add ${labels[inputs.section]} ${inputs.key}`,
  async probe(ctx, inputs) {
    const adapter = adapterOf(inputs.harness);
    if (adapter.entryStores[inputs.section] === undefined) {
      return {
        known: false,
        reason: `handspike cannot read ${adapter.label} ${labels[inputs.section]}s back`,
        findings: { harness: inputs.harness, section: inputs.section },
      };
    }
    const option = optionShaped(inputs);
    if (option !== undefined) {
      return {
        known: false,
        reason: `${option} begins with a dash, which the ${adapter.label} CLI would read as an option`,
        findings: { harness: inputs.harness, section: inputs.section, key: inputs.key, option },
      };
    }
    const sections = await ctx.memo(`harness:${inputs.harness}:${ctx.executor.home}`, () =>
      readStores(ctx, adapter),
    );
    const section = sections.get(inputs.section)!;
    if (!section.ok) {
      return { known: false, reason: section.reason, findings: section.findings };
    }
    return Object.hasOwn(section.entries, inputs.key)
      ? { known: true, found: { present: true, value: section.entries[inputs.key] } }
      : { known: true, found: { present: false } };
  },
  // Both sides are compared in the captured `~/` form (ADR-0039), so a `~/` declaration the tool
  // stores in full holds.
  check: (inputs, found, home) =>
    found.present &&
    declaredMatches(homeRelative(inputs.declared, home), homeRelative(found.value, home)),
  // The declaration with each secret as its fingerprint, and the live entry read the same way; the
  // CLI's arguments are not kept, since re-checking runs no CLI.
  drift: {
    recorded: entryRecorded,
    record: (inputs, _found, home) => ({
      harness: inputs.harness,
      section: inputs.section,
      key: inputs.key,
      declared: redactValue(homeRelative(inputs.declared, home)) as EntryInputs['declared'],
    }),
    async probe(ctx, recorded) {
      const adapter = adapterOf(recorded.harness);
      if (adapter.entryStores[recorded.section] === undefined) {
        return {
          known: false,
          reason: `handspike cannot read ${adapter.label} ${labels[recorded.section]}s back`,
          findings: { harness: recorded.harness, section: recorded.section },
        };
      }
      const sections = await ctx.memo(`harness:${recorded.harness}:${ctx.executor.home}`, () =>
        readStores(ctx, adapter),
      );
      const section = sections.get(recorded.section)!;
      if (!section.ok) {
        return { known: false, reason: section.reason, findings: section.findings };
      }
      if (!Object.hasOwn(section.entries, recorded.key)) {
        return { known: true, found: { present: false } };
      }
      const live = homeRelative(section.entries[recorded.key], ctx.executor.home);
      return { known: true, found: { present: true, value: redactValue(live) } };
    },
    holds: (recorded, found, home) =>
      found.present && declaredMatches(homeRelative(recorded.declared, home), found.value),
  } satisfies Drift<EntryInputs, EntryFound, z.infer<typeof entryRecorded>>,
  async apply(ctx, inputs, found) {
    const adapter = adapterOf(inputs.harness);
    if (found.present && inputs.remove === undefined) {
      return {
        ok: false,
        detail: `${labels[inputs.section]} ${inputs.key} is there and differs from the declaration, and ${adapter.cli.program} cannot change it; remove it first`,
      };
    }
    // The CLI writes through a link, so what the link leads to is what is backed up.
    const saved: string[] = [];
    for (const file of adapter.entryStores[inputs.section]?.writes ?? []) {
      const path = resolvePath(ctx.executor, file);
      const backup = await ctx.backup(await ctx.executor.physicalPath(path, { follow: true }));
      if (backup !== null) {
        saved.push(backup);
      }
    }
    const backups = saved.length === 0 ? '' : `; backup in ${saved.join(', ')}`;
    const live = found.present ? found.value : null;
    if (found.present) {
      const removed = await runCli(ctx, adapter, inputs.remove!, live);
      if (!removed.ok) {
        return removed;
      }
    }
    const added = await runCli(ctx, adapter, inputs.add, live);
    if (!added.ok) {
      return found.present
        ? {
            ok: false,
            detail: `removed ${labels[inputs.section]} ${inputs.key}${backups}; ${added.detail}`,
          }
        : added;
    }
    return {
      ok: true,
      detail: `${found.present ? 're-added' : 'added'} ${labels[inputs.section]} ${inputs.key} with ${adapter.cli.program}${backups}`,
    };
  },
};
