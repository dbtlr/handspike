import { OutcomeUnknownError } from '../executor/bounded.js';
import { NeedsSudoError } from '../executor/sudo.js';
import { keep } from '../formula/drift.js';
import type { FormulaContext } from '../formula/formula.js';
import type { formulaPass } from '../formula/run.js';
import { checkFullPasswordlessSudo } from '../inventory/permissions.js';
import { aptAdapter, describeUnfinished } from '../packages/apt.js';
import { brewOffer, matchesPackage } from '../packages/brew.js';
import { miseAdapter, miseOverride } from '../packages/mise.js';
import { canAutoUpdate } from '../packages/schema.js';
import type { AptOperation, BrewItem, MiseItem, PackageItem } from '../packages/schema.js';
import {
  installedByHandspike,
  observe,
  observeApt,
  observeMise,
  outdated,
  packageFormula,
  refreshApt,
} from './packages.js';
import type { PackageFound } from './packages.js';

type Evidence = { from: string[]; candidate?: string };
type Reading =
  | { status: 'unknown' | 'current' }
  | ({ status: 'held'; reason: string; discovered?: boolean } & Evidence)
  | ({ status: 'eligible'; found: PackageFound } & Evidence);

const current = { status: 'current' } as const;
const unknown = { status: 'unknown' } as const;
export const authorizationHold = 'needs sudo, apply with one-run authorization';

/** The applied policy is from before it listed what other declared apt packages allow. */
const unlistedHold =
  'the applied update policy does not list the other declared apt packages, apply the new policy';

async function miseUpgrade(ctx: FormulaContext, item: MiseItem): Promise<Reading> {
  const { install, mise } = await observeMise(ctx, item, false);
  if (!install || !mise.versions.length) {
    return current;
  }
  const active = mise.resolved;
  if (!active || !mise.versions.includes(active)) {
    return unknown;
  }
  const { candidate, update } = await miseAdapter.offer(ctx.executor, install, item, active);
  const evidence = { from: mise.versions, ...(candidate && { candidate }) };
  if (update.status === 'current') {
    return current;
  }
  if (update.status === 'held') {
    return { ...evidence, ...update };
  }
  if (update.status !== 'eligible' || !update.target) {
    return unknown;
  }
  const other = miseOverride(mise);
  if (other || !install.writable) {
    return {
      ...evidence,
      status: 'held',
      reason: other ? 'another mise configuration takes precedence' : 'mise is not writable',
    };
  }
  return {
    status: 'eligible',
    from: mise.versions,
    candidate: update.target,
    found: {
      install,
      mise: { ...mise, target: update.target },
      installedByHandspike: installedByHandspike(ctx, item, true),
    },
  };
}

async function brewUpgrade(ctx: FormulaContext, item: BrewItem): Promise<Reading> {
  const { install, rows } = await observe(ctx, item);
  const row = rows.find((each) => matchesPackage(each, item));
  if (!install || !row) {
    return current;
  }
  const offer = brewOffer(row, await outdated(ctx, install, item, row), item);
  const evidence = {
    from: row.versions,
    ...(offer.candidate && { candidate: offer.candidate }),
  };
  if (!offer.outdated && !offer.update) {
    return current;
  }
  if (offer.update?.status === 'held') {
    return { ...evidence, ...offer.update };
  }
  if (offer.update?.status !== 'eligible' || !offer.candidate) {
    return unknown;
  }
  if (!install.writable) {
    return { ...evidence, status: 'held', reason: 'Homebrew is not writable' };
  }
  return {
    ...evidence,
    status: 'eligible',
    found: { install, row: offer, installedByHandspike: installedByHandspike(ctx, item, true) },
  };
}

async function aptUpgrade(
  { formulaCtx: ctx, forget }: ReturnType<typeof formulaPass>,
  item: AptOperation,
  canRefresh: boolean,
): Promise<Reading> {
  let apt = await observeApt(ctx, item, true);
  if (!apt?.row) {
    return current;
  }
  if (!apt.update || apt.update.status === 'unknown') {
    return unknown;
  }
  const evidenceOf = (row: { version: string }, candidate?: string) => ({
    from: [row.version],
    ...(candidate && { candidate }),
  });
  // An installed package can become outdated when the index is refreshed.
  // Read it again before deciding, and share this one refresh with the write.
  if (canRefresh && !apt.held && !apt.interrupted && !apt.unfinished.length) {
    try {
      if (!(await refreshApt(ctx)).ok) {
        return unknown;
      }
    } catch (error) {
      if (error instanceof NeedsSudoError) {
        return {
          ...evidenceOf(apt.row, apt.candidate),
          status: 'held',
          reason: authorizationHold,
          discovered: true,
        };
      }
      return unknown;
    }
    forget();
    apt = await observeApt(ctx, item, true);
    if (!apt?.row || !apt.update || apt.update.status === 'unknown') {
      return unknown;
    }
  }
  const evidence = evidenceOf(apt.row, apt.candidate);
  if (!apt.interrupted && apt.unfinished.length && apt.update.status !== 'current') {
    return { ...evidence, status: 'held', reason: describeUnfinished(apt.unfinished) };
  }
  if (apt.update.status === 'held') {
    return { ...evidence, ...apt.update };
  }
  if (apt.update.status === 'current') {
    return current;
  }
  if (apt.held || apt.interrupted) {
    return {
      ...evidence,
      status: 'held',
      reason: apt.held ? 'apt-mark hold' : 'dpkg was interrupted',
    };
  }
  if (canRefresh && apt.update.status === 'eligible' && apt.update.target) {
    if (!item.aptPeers) {
      return { ...evidence, status: 'held', reason: unlistedHold };
    }
    const plan = await aptAdapter.transaction(
      ctx.executor,
      `${item.name}=${apt.update.target}`,
      true,
      item,
    );
    if ('hold' in plan) {
      return { ...evidence, status: 'held', reason: plan.hold };
    }
  }
  return {
    ...evidence,
    status: 'eligible',
    found: { apt, installedByHandspike: installedByHandspike(ctx, item, true) },
  };
}

/** A live read of an installed item. An absent item never enters the installation path. */
export async function readUpgrade(
  pass: ReturnType<typeof formulaPass>,
  item: PackageItem,
  elevation: 'user' | 'sudo',
  discovered: boolean,
): Promise<Reading> {
  if (!canAutoUpdate(item)) {
    return unknown;
  }
  // A discovered need waits for an operator's apply, whatever the Node allows now.
  const needsSudo =
    discovered ||
    (item.manager === 'apt' &&
      elevation === 'sudo' &&
      (await pass.formulaCtx.memo('full-passwordless-sudo', async () =>
        checkFullPasswordlessSudo(pass.formulaCtx.executor),
      )) !== 'allowed');
  try {
    const offer =
      item.manager === 'apt'
        ? await aptUpgrade(pass, item, !needsSudo)
        : item.manager === 'mise'
          ? await miseUpgrade(pass.formulaCtx, item)
          : await brewUpgrade(pass.formulaCtx, item);
    if (needsSudo && offer.status === 'eligible') {
      return {
        status: 'held',
        reason: authorizationHold,
        from: offer.from,
        ...(offer.candidate && { candidate: offer.candidate }),
      };
    }
    return offer;
  } catch {
    // Inconclusive checks neither authorize a change nor clear a hold.
    return unknown;
  }
}

/** The same apply, verification and recorded form as an operator's package operation. */
export async function upgrade(
  pass: ReturnType<typeof formulaPass>,
  item: PackageItem,
  found: PackageFound,
) {
  const { formulaCtx: ctx, forget } = pass;
  try {
    const changed = await packageFormula.apply(ctx, item, found).finally(forget);
    if (!changed.ok) {
      return { ok: false, reason: 'package upgrade failed' } as const;
    }
    const verified = await packageFormula.probe({ ...ctx, written: changed.written?.get(0) }, item);
    if (verified.known && packageFormula.check(item, verified.found, ctx.executor.home)) {
      const kept = keep(packageFormula, item, verified.found, ctx.executor.home);
      if (kept.kind === 'record') {
        return { ok: true, kept } as const;
      }
    }
    return { ok: false, reason: 'could not verify and keep the upgrade' } as const;
  } catch (error) {
    if (error instanceof OutcomeUnknownError) {
      return { ok: false, outcomeUnknown: true, reason: error.message } as const;
    }
    return {
      ok: false,
      reason: error instanceof NeedsSudoError ? authorizationHold : 'package upgrade failed',
    } as const;
  }
}
