import { z } from 'zod';

import { homeRelative } from '../capture/home.js';
import { withoutUserInfo, withoutUserInfoOf } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';

/** A tap, from a remote when its repository is not named `homebrew-<name>`. */
const tapInputs = z.strictObject({ tap: z.string().min(1), url: z.string().min(1).optional() });
/** `latest`: the formula follows each release, so one that is behind is upgraded (ADR-0020). */
const formulaInputs = z.strictObject({ name: z.string().min(1), latest: z.boolean() });
/** Only the cask: the probe finds whether an app is already there to adopt, so every planner builds equal inputs. */
const caskInputs = z.strictObject({ cask: z.string().min(1) });

export type BrewTapInputs = z.infer<typeof tapInputs>;
export type BrewFormulaInputs = z.infer<typeof formulaInputs>;
export type BrewCaskInputs = z.infer<typeof caskInputs>;

/** What one `brew` read gave: its JSON, or why it is not a shape the formulas know. */
type Read<T> = { ok: true; data: T } | { ok: false; reason: string; findings: unknown };

/**
 * Runs `brew <args>` in the home folder and reads its whole output as JSON through `schema`. Brew
 * prints its progress lines (`==> Downloading Homebrew API data`) to stderr when its output is not a
 * terminal.
 */
async function readJson<T>(
  ctx: FormulaContext,
  args: string[],
  schema: z.ZodType<T>,
): Promise<Read<T>> {
  const command = `brew ${args.join(' ')}`;
  const result = await ctx.executor.run('brew', args, { cwd: ctx.executor.home });
  if (result === undefined) {
    throw new Error('brew is not installed');
  }
  if (result.code !== 0) {
    return {
      ok: false,
      reason: `${command} failed: ${errorLines(result)}`,
      findings: { command, code: result.code, stderr: result.stderr },
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return {
      ok: false,
      reason: `${command} did not print JSON`,
      findings: { command, stdout: result.stdout.slice(0, 500) },
    };
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        reason: `${command} printed JSON in a shape handspike does not know: ${parsed.error.message}`,
        findings: { command, stdout: result.stdout.slice(0, 500) },
      };
}

/** Runs `brew <args>` in the home folder, or says why it did not work. */
async function runBrew(
  ctx: FormulaContext,
  args: string[],
): Promise<{ ok: boolean; detail: string }> {
  const result = await ctx.executor.run('brew', args, { cwd: ctx.executor.home });
  if (result === undefined) {
    return { ok: false, detail: 'brew is not installed' };
  }
  return result.code === 0
    ? { ok: true, detail: `brew ${args.join(' ')}` }
    : { ok: false, detail: `brew ${args.join(' ')}: ${errorLines(result)}` };
}

const unknown = <T>(read: Extract<Read<T>, { ok: false }>): Probed<never> => ({
  known: false,
  reason: read.reason,
  findings: read.findings,
});

// --- brew.tap ---------------------------------------------------------------------------------

/** `brew tap-info --installed` also lists the official taps, with `installed` false when they are not tapped. */
const tapInfoSchema = z.array(
  z.object({
    name: z.string(),
    installed: z.boolean(),
    remote: z.string().nullable().optional(),
  }),
);

/** What `brew tap-info` says about the tap: not installed, or installed from a remote (null when brew gives none). */
export type BrewTapFound = { installed: false } | { installed: true; remote: string | null };

/** True when two tap names are one tap: brew lowercases a tap's name when it taps it. */
export const sameTap = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * A remote without a trailing slash or `.git`, so `…/tools` and `…/tools.git` are one repository,
 * and without the user or token before its host, which is how the account signs in.
 */
const sameRemote = (a: string, b: string): boolean => {
  const bare = (url: string) =>
    withoutUserInfo(url)
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
  return bare(a) === bare(b);
};

/**
 * True when an installed tap's remote is the declared one, or none is declared. A tap with no
 * remote never matches a declared `url`. The planner uses it on the remote capture saw, the probe
 * on the remote it read, so a tap the planner leaves out is one the probe would find holding.
 */
export const tapRemoteHolds = (url: string | undefined, remote: string | null): boolean =>
  url === undefined || (remote !== null && sameRemote(remote, url));

/**
 * One tap installed (ADR-0017). Without a `url` any installed copy holds. With one, only a tap
 * cloned from that remote does: one installed from another remote is a shape the formula does not
 * change, since retapping would replace what someone chose.
 */
export const brewTap: Formula<BrewTapInputs, BrewTapFound> = {
  name: 'brew.tap',
  version: 2,
  privilege: 'user',
  inputs: tapInputs,
  subject: (inputs) => inputs.tap,
  describe: (inputs) =>
    `brew tap ${inputs.tap}${inputs.url === undefined ? '' : ` ${withoutUserInfo(inputs.url)}`}`,
  async probe(ctx, inputs): Promise<Probed<BrewTapFound>> {
    const { home } = ctx.executor;
    const listed = await ctx.memo(`brew:tap-info:${home}`, () =>
      readJson(ctx, ['tap-info', '--json', '--installed'], tapInfoSchema),
    );
    if (!listed.ok) {
      return unknown(listed);
    }
    const found = listed.data.find((t) => t.installed && sameTap(t.name, inputs.tap));
    if (found === undefined) {
      return { known: true, found: { installed: false } };
    }
    // Shown and recorded without the user or token a remote can hold.
    const remote = found.remote == null ? null : withoutUserInfo(found.remote);
    // Both sides are compared in the captured `~/` form (ADR-0039), as the planner compares them,
    // and without a user or token first, as capture records a remote.
    const url =
      inputs.url === undefined ? undefined : homeRelative(withoutUserInfo(inputs.url), home);
    if (!tapRemoteHolds(url, remote === null ? null : homeRelative(remote, home))) {
      return {
        known: false,
        reason: `${inputs.tap} is installed from ${remote ?? 'no remote'}, not ${withoutUserInfo(inputs.url ?? '')}`,
        findings: { tap: found.name, remote, url: withoutUserInfo(inputs.url ?? '') },
      };
    }
    return { known: true, found: { installed: true, remote } };
  },
  check: (_inputs, found) => found.installed,
  // The remote is kept without the user or token it can hold, which the probe leaves out too.
  drift: {
    recorded: tapInputs,
    record: (inputs) =>
      inputs.url === undefined
        ? { tap: inputs.tap }
        : { ...inputs, url: withoutUserInfo(inputs.url) },
    probe: (ctx, recorded) => brewTap.probe(ctx, recorded),
    holds: (recorded, found, home) => brewTap.check(recorded, found, home),
  } satisfies Drift<BrewTapInputs, BrewTapFound, BrewTapInputs>,
  async apply(ctx, inputs) {
    const ran = await runBrew(ctx, [
      'tap',
      inputs.tap,
      ...(inputs.url === undefined ? [] : [inputs.url]),
    ]);
    // brew gets the URL as declared; what is reported leaves out a user or token in it.
    const detail =
      inputs.url === undefined ? ran.detail : withoutUserInfoOf(inputs.url, ran.detail);
    return { ok: ran.ok, detail };
  },
};

// --- brew.formula -----------------------------------------------------------------------------

/** One installed formula by the names brew resolves to it, as capture records it and the probe reads it. */
export type BrewFormulaNames = {
  full_name: string;
  tap: string | null;
  aliases?: readonly string[];
  oldnames?: readonly string[];
};

/**
 * The short name a declared name gives within an official tap: the name itself when it has no
 * slash, the rest when the tap is spelled out (`homebrew/core/jq`), and null for a full name of
 * any other tap.
 */
function shortIn(declared: string, tap: string): string | null {
  const prefix = `${tap}/`;
  if (declared.toLowerCase().startsWith(prefix)) {
    return declared.slice(prefix.length);
  }
  return declared.includes('/') ? null : declared;
}

/**
 * True when a declared formula name means this installed formula. A full name of another tap,
 * `user/repo/name`, is that formula, in any letter case, as brew lower-cases a tap. A name with
 * no slash, or with `homebrew/core/` spelled out, is a formula of homebrew/core by its name, an
 * alias, or an old name, and never another tap's formula of that short name: `formulaNamesake`
 * finds that one. The planner uses both on what capture saw, the probe on what it read, so they
 * agree.
 */
export function formulaIs(declared: string, formula: BrewFormulaNames): boolean {
  const short = shortIn(declared, 'homebrew/core');
  if (short === null) {
    return formula.full_name.toLowerCase() === declared.toLowerCase();
  }
  return (
    formula.tap === 'homebrew/core' &&
    (formula.full_name === short ||
      (formula.aliases ?? []).includes(short) ||
      (formula.oldnames ?? []).includes(short))
  );
}

/**
 * The installed thing of another tap whose short name a declared name with no slash also is. One
 * with no tap, installed from a local file, has no other name to declare, so it is not one.
 */
const namesake = (declared: string, official: string, installed: readonly FullName[]) =>
  declared.includes('/')
    ? undefined
    : installed.find(
        (i) => i.tap !== null && i.tap !== official && i.full.split('/').at(-1) === declared,
      )?.full;

type FullName = { full: string; tap: string | null };

/**
 * Why a short name is refused when brew could mean either of two things by it: the official
 * tap's, or the installed one of another tap that `brew install` would call already installed.
 * Handspike does not choose; the layers say which, by a full name.
 */
const ambiguous = (declared: string, official: string, other: string): string =>
  `${declared} could be ${official}/${declared} or the installed ${other}; declare it by one of those names`;

/**
 * For a declared formula name no installed formula answers to (`formulaIs`): why it is refused,
 * when an installed formula of another tap has it as its short name. Undefined otherwise.
 */
export function formulaNamesake(
  declared: string,
  formulae: readonly BrewFormulaNames[],
): string | undefined {
  const other = namesake(
    declared,
    'homebrew/core',
    formulae.map((f) => ({ full: f.full_name, tap: f.tap })),
  );
  return other === undefined ? undefined : ambiguous(declared, 'homebrew/core', other);
}

/** One installed cask by the tokens brew resolves to it, as capture records it and the probe reads it. */
export type BrewCaskNames = {
  full_token: string;
  tap: string | null;
  old_tokens?: readonly string[];
};

/** As `formulaIs`, for a cask: its official tap is homebrew/cask, and its other names are old tokens. */
export function caskIs(declared: string, cask: BrewCaskNames): boolean {
  const short = shortIn(declared, 'homebrew/cask');
  if (short === null) {
    return cask.full_token.toLowerCase() === declared.toLowerCase();
  }
  return (
    cask.tap === 'homebrew/cask' &&
    (cask.full_token === short || (cask.old_tokens ?? []).includes(short))
  );
}

/** As `formulaNamesake`, for a cask token no installed cask answers to. */
export function caskNamesake(
  declared: string,
  casks: readonly BrewCaskNames[],
): string | undefined {
  const other = namesake(
    declared,
    'homebrew/cask',
    casks.map((c) => ({ full: c.full_token, tap: c.tap })),
  );
  return other === undefined ? undefined : ambiguous(declared, 'homebrew/cask', other);
}

const infoSchema = z.object({
  formulae: z.array(
    z.object({
      full_name: z.string(),
      tap: z.string().nullable(),
      aliases: z.array(z.string()),
      oldnames: z.array(z.string()),
      installed: z.array(z.object({ installed_on_request: z.boolean().optional() })),
    }),
  ),
  casks: z.array(
    z.object({
      full_token: z.string(),
      tap: z.string().nullable(),
      old_tokens: z.array(z.string()),
    }),
  ),
});

/** `brew outdated` names each formula by its full name. */
const outdatedSchema = z.object({ formulae: z.array(z.object({ name: z.string() })) });

/** What brew says about one formula: installed on request, and behind its latest release. */
export type BrewFormulaFound = { installed: boolean; outdated: boolean };

/** `brew info --installed`, shared by every brew probe of a run. */
const readInfo = (ctx: FormulaContext) =>
  ctx.memo(`brew:info:${ctx.executor.home}`, () =>
    readJson(ctx, ['info', '--installed', '--json=v2'], infoSchema),
  );

/**
 * One formula installed, and, for `latest`, up to date (ADR-0017, ADR-0020). A formula counts as
 * installed when it was installed on request, as the planner counts it, so one that is there only
 * as a dependency is installed again, which marks it requested. Casks are not upgraded, since they
 * update themselves. Missing formulae share one `brew install` and outdated ones one `brew upgrade`.
 */
export const brewFormula: Formula<BrewFormulaInputs, BrewFormulaFound> = {
  name: 'brew.formula',
  version: 2,
  privilege: 'user',
  inputs: formulaInputs,
  subject: (inputs) => inputs.name,
  describe: (inputs) =>
    inputs.latest ? `brew latest ${inputs.name}` : `brew install ${inputs.name}`,
  async probe(ctx, inputs): Promise<Probed<BrewFormulaFound>> {
    const info = await readInfo(ctx);
    if (!info.ok) {
      return unknown(info);
    }
    const installed = info.data.formulae.find((f) => formulaIs(inputs.name, f));
    const refused =
      installed === undefined ? formulaNamesake(inputs.name, info.data.formulae) : undefined;
    if (refused !== undefined) {
      return { known: false, reason: refused, findings: { name: inputs.name } };
    }
    const onRequest = installed?.installed.some((i) => i.installed_on_request === true) ?? false;
    if (!inputs.latest || installed === undefined) {
      return { known: true, found: { installed: onRequest, outdated: false } };
    }
    const outdated = await ctx.memo(`brew:outdated:${ctx.executor.home}`, () =>
      readJson(ctx, ['outdated', '--formula', '--json=v2'], outdatedSchema),
    );
    if (!outdated.ok) {
      return unknown(outdated);
    }
    return {
      known: true,
      found: {
        installed: onRequest,
        outdated: outdated.data.formulae.some((o) => o.name === installed.full_name),
      },
    };
  },
  check: (inputs, found) => found.installed && (!inputs.latest || !found.outdated),
  // What was reached is the formula installed on request: a newer release is not drift, so the
  // recorded form never follows the latest, and its probe never runs `brew outdated`.
  drift: {
    recorded: formulaInputs,
    record: (inputs) => ({ ...inputs, latest: false }),
    probe: (ctx, recorded) => brewFormula.probe(ctx, recorded),
    holds: (recorded, found, home) => brewFormula.check(recorded, found, home),
  } satisfies Drift<BrewFormulaInputs, BrewFormulaFound, BrewFormulaInputs>,
  apply: (ctx, inputs, found) => brewFormula.applyMany!(ctx, [{ inputs, found }]),
  async applyMany(ctx, items) {
    const toInstall = items.filter((i) => !i.found.installed);
    const toUpgrade = items.filter((i) => i.found.installed);
    const ran = [];
    if (toInstall.length > 0) {
      const names = toInstall.map((i) => i.inputs.name);
      const together = await runBrew(ctx, ['install', ...names]);
      ran.push(together);
      // brew checks every name before it installs any, so one it does not know fails them all.
      // Each is then installed on its own, and only the bad one fails.
      if (!together.ok && names.length > 1) {
        for (const name of names) {
          ran.push(await runBrew(ctx, ['install', name]));
        }
      }
    }
    if (toUpgrade.length > 0) {
      ran.push(await runBrew(ctx, ['upgrade', ...toUpgrade.map((i) => i.inputs.name)]));
    }
    return { ok: ran.every((r) => r.ok), detail: ran.map((r) => r.detail).join('; ') };
  },
};

// --- brew.cask --------------------------------------------------------------------------------

const caskInfoSchema = z.object({
  casks: z.array(
    z.object({
      token: z.string(),
      artifacts: z.array(z.record(z.string(), z.unknown())).default([]),
    }),
  ),
});

/** What the probe found of one cask: installed through brew, or an app of its already in place. */
export type BrewCaskFound = { installed: boolean; appPresent: boolean };

/**
 * The paths the cask puts its apps at: each `app` artifact's `target`, as brew resolves it for
 * this Node. An artifact with an `app` and no `target` is a shape this reader does not know.
 */
function appTargets(artifacts: Record<string, unknown>[]): string[] | null {
  const targets: string[] = [];
  for (const artifact of artifacts) {
    if (!('app' in artifact)) {
      continue;
    }
    if (typeof artifact.target !== 'string') {
      return null;
    }
    targets.push(artifact.target);
  }
  return targets;
}

/** True when anything is at the path, as a folder, file, or link: an app by hand or from the App Store. */
async function present(executor: Executor, path: string): Promise<boolean> {
  return (await executor.stat(path, { follow: false })) !== null;
}

/**
 * One cask installed through Homebrew (ADR-0017, ADR-0019). An app of the cask already on the Node,
 * by hand or from the App Store, is taken over with `--adopt`, which brew refuses when the app is
 * not the one the cask installs: the app is then left as it is. Casks update themselves
 * (`auto_updates`), so one that is installed holds.
 */
export const brewCask: Formula<BrewCaskInputs, BrewCaskFound> = {
  name: 'brew.cask',
  version: 2,
  privilege: 'user',
  inputs: caskInputs,
  subject: (inputs) => inputs.cask,
  describe: (inputs) => `brew install --cask ${inputs.cask}`,
  async probe(ctx, inputs): Promise<Probed<BrewCaskFound>> {
    const info = await readInfo(ctx);
    if (!info.ok) {
      return unknown(info);
    }
    if (info.data.casks.some((c) => caskIs(inputs.cask, c))) {
      return { known: true, found: { installed: true, appPresent: false } };
    }
    const refused = caskNamesake(inputs.cask, info.data.casks);
    if (refused !== undefined) {
      return { known: false, reason: refused, findings: { cask: inputs.cask } };
    }
    const cask = await ctx.memo(`brew:cask-info:${ctx.executor.home}:${inputs.cask}`, () =>
      readJson(ctx, ['info', '--cask', '--json=v2', inputs.cask], caskInfoSchema),
    );
    if (!cask.ok) {
      return unknown(cask);
    }
    const artifacts = cask.data.casks[0]?.artifacts ?? [];
    const targets = appTargets(artifacts);
    if (targets === null) {
      return {
        known: false,
        reason: `${inputs.cask} has an app that brew gives no target for`,
        findings: { cask: inputs.cask, artifacts },
      };
    }
    let appPresent = false;
    for (const target of targets) {
      if (await present(ctx.executor, target)) {
        appPresent = true;
      }
    }
    return { known: true, found: { installed: false, appPresent } };
  },
  check: (_inputs, found) => found.installed,
  // The cask installed through brew, read from what is installed alone: the probe's `brew info
  // --cask` for a cask that is not installed can ask Homebrew's API.
  drift: {
    recorded: caskInputs,
    record: (inputs) => inputs,
    async probe(ctx, recorded): Promise<Probed<BrewCaskFound>> {
      const info = await readInfo(ctx);
      if (!info.ok) {
        return unknown(info);
      }
      const installed = info.data.casks.some((c) => caskIs(recorded.cask, c));
      return { known: true, found: { installed, appPresent: false } };
    },
    holds: (_recorded, found) => found.installed,
  } satisfies Drift<BrewCaskInputs, BrewCaskFound, BrewCaskInputs>,
  async apply(ctx, inputs, found) {
    const ran = await runBrew(ctx, [
      'install',
      '--cask',
      ...(found.appPresent ? ['--adopt'] : []),
      inputs.cask,
    ]);
    if (!ran.ok && found.appPresent) {
      return {
        ok: false,
        detail: `the installed app is not the one the cask installs, so brew would not adopt it; it was left as it is. ${ran.detail}`,
      };
    }
    return { ok: ran.ok, detail: ran.detail };
  },
};
