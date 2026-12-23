import { discoveryExecutor } from '@handspike/engine/executor/sudo.js';
import { formulaPass } from '@handspike/engine/formula/run.js';
import { keptPackage, packageFormula } from '@handspike/engine/formulas/packages.js';
import { appliedPolicy, policyId, updateFormula } from '@handspike/engine/formulas/updates.js';
import { authorizationHold, readUpgrade, upgrade } from '@handspike/engine/formulas/upgrades.js';
import { packageKey, selectedItems } from '@handspike/engine/packages/schema.js';

import type { KeptStore } from '../state/kept.js';
import type { LocalLog } from '../state/log.js';
import { agentActivity } from './activity.js';
import type { RunQueueOptions } from './queue.js';

const unsettledHold =
  'The outcome of the last change of this package is unknown. Check the Node, then apply again.';

type Options = Pick<RunQueueOptions, 'clock' | 'formulas' | 'backupDir' | 'executor'> & {
  kept: Pick<KeptStore, 'all' | 'apply' | 'checked' | 'checkedAt' | 'packageNeeds' | 'packageSudo'>;
  log: LocalLog;
  stopping: () => boolean;
};

/** Called under the queue's exclusive turn, outside every pushed run and its sudo scope. */
export async function checkPackages({
  executor,
  clock,
  kept,
  log,
  formulas,
  backupDir,
  stopping,
}: Options) {
  const rows = kept.all();
  const policy = appliedPolicy(rows);
  if (
    !policy?.items.length ||
    formulas.get(updateFormula.name)?.version !== updateFormula.version ||
    formulas.get(packageFormula.name)?.version !== packageFormula.version
  ) {
    return;
  }
  const previous = new Map(rows.map((row) => [row.thing, row]));
  const last = Math.max(
    Date.parse(previous.get(policyId)!.keptAt),
    Date.parse(kept.checkedAt('upgrades') ?? '1970-01-01'),
  );
  const now = () => clock().toISOString();
  if (clock().getTime() - last < policy.intervalSeconds * 1000) {
    return;
  }
  kept.checked('upgrades', now());
  const activity = agentActivity(log);
  const pass = formulaPass({
    backupDir: backupDir(),
    executor: discoveryExecutor(executor),
    previous,
  });
  for (const selected of selectedItems(policy)) {
    const item =
      selected.manager === 'apt'
        ? { ...selected, aptPeers: policy.aptPeers?.filter(({ name }) => name !== selected.name) }
        : selected;
    if (stopping()) {
      return;
    }
    const subject = `${packageFormula.name}:${packageKey(item)}`;
    if (formulas.get(packageFormula.name)?.changesNetwork?.(item)) {
      activity.observeHold(
        subject,
        { reason: 'A network change needs a reviewed plan and an attended apply.' },
        now(),
      );
      continue;
    }
    const requiresApproval = kept.packageNeeds().includes(subject);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one manager command at a time.
    const offer = await readUpgrade(pass, item, policy.aptElevation, requiresApproval);
    if (stopping()) {
      return;
    }
    if (offer.status === 'held' && offer.discovered) {
      kept.packageSudo(subject, true);
    }
    if (offer.status === 'unknown') {
      continue;
    }
    // The last attempt may still be at work, so no other starts beside it. An operator's apply settles
    // it, and an item that is no longer eligible needs no attempt.
    const unsettled = offer.status === 'eligible' && activity.outcomeUnknown(subject);
    const held = offer.status === 'held' ? offer : null;
    activity.observeHold(subject, unsettled ? { ...offer, reason: unsettledHold } : held, now());
    if (offer.status !== 'eligible' || unsettled) {
      continue;
    }
    const attempt = activity.begin(
      subject,
      { ...offer, reason: 'scheduled package upgrade' },
      now(),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- verify and keep before the next change.
    const result = await upgrade(pass, item, offer.found);
    if (result.ok) {
      kept.apply(subject, result.kept, now());
      const to = keptPackage({ ...result.kept, thing: subject })?.versions;
      activity.finish(
        attempt,
        { event: 'completed', reason: 'verified package upgrade', ...(to && { to }) },
        now(),
      );
    } else if ('outcomeUnknown' in result) {
      activity.finish(attempt, { event: 'interrupted', reason: result.reason }, now());
      // The upgrade may still run, so no other starts beside it.
      return;
    } else {
      activity.finish(attempt, { event: 'failed', reason: result.reason }, now());
      if (result.reason === authorizationHold) {
        kept.packageSudo(subject, true);
        activity.observeHold(subject, { ...offer, reason: result.reason }, now());
      }
    }
  }
}
