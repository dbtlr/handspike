import {
  describeBehind,
  describeNetworkHold,
  describeOperationChange,
} from '@handspike/api/describe.js';
import type { RunRecord, StateAnswer } from '@handspike/api/requests.js';
import { describeUnfinished } from '@handspike/engine/packages/apt.js';
import type { ActionHandler } from '@loomcli/core';

import type { stateCommand } from '../commands/state.js';

// `handspike state`: what the Hub holds about this Node, or one of its runs.

/** What `state` writes to stdout: the Hub's summary of the Node, or the run `--run` names. */
export type StateResult = StateAnswer | RunRecord;

const plural = (count: number): string => `${String(count)} ${count === 1 ? 'thing' : 'things'}`;

/** What the Hub holds of the Node's drift as lines for a person. */
function describeDrift(drift: StateAnswer['drift']): string[] {
  if (drift === undefined) {
    return ['Drift has not been checked yet.'];
  }
  const { retired } = drift;
  const coverage: string[] = [];
  if (retired !== undefined && retired.things.length + retired.omitted > 0) {
    coverage.push(
      `Lost coverage (${plural(retired.things.length + retired.omitted)}):`,
      ...retired.things.map(
        ({ heardAt, thing }) =>
          `  ${thing}: formula retired, no longer checked. The Hub first heard of this at ${heardAt}.`,
      ),
    );
    if (retired.omitted > 0) {
      coverage.push(`  and ${String(retired.omitted)} more`);
    }
  }
  if (drift.things.length === 0 && drift.omitted === 0) {
    return coverage.length === 0
      ? [`Everything the Agent keeps still holds, as of ${drift.checkedAt}.`]
      : [`No drift found as of ${drift.checkedAt}.`, ...coverage];
  }
  return [
    `Drift (${plural(drift.things.length + drift.omitted)}):`,
    ...drift.things.map(
      ({ detail, heardAt, outcome, thing }) => `  ${thing} ${outcome}, heard ${heardAt}: ${detail}`,
    ),
    ...(drift.omitted === 0 ? [] : [`  and ${String(drift.omitted)} more`]),
    ...coverage,
  ];
}

type PackageRow = Readonly<{
  name: string;
  versions: readonly string[];
  reason: string;
  outdated?: boolean | undefined;
  held?: boolean | undefined;
  candidate?: string | undefined;
  update?: NonNullable<StateAnswer['packages']>['rows'][number]['update'];
  declared: boolean;
  installedByHandspike: boolean;
}>;

/**
 * One installed item, after its manager's prefix, such as `brew formula` or `mise`. `updates`
 * says that an absent `outdated` means the manager could not tell, as apt without an index.
 */
function packageLine(
  prefix: string,
  row: PackageRow,
  updates: 'known' | 'unknown' = 'known',
): string {
  const labels = [row.declared ? 'declared' : 'undeclared', row.reason];
  if (row.outdated) {
    labels.push('outdated');
  } else if (row.outdated === undefined && updates === 'unknown' && !row.update) {
    labels.push('update unknown');
  }
  if (row.candidate) {
    labels.push(`candidate ${row.candidate}`);
  }
  const update = row.update;
  if (update?.status === 'eligible') {
    labels.push(
      update.target && update.target !== row.candidate ? `eligible ${update.target}` : 'eligible',
    );
  } else if (update?.status === 'held' || update?.status === 'unknown') {
    labels.push(update.status === 'held' ? 'held' : 'update unknown', update.reason);
  }
  if (row.held && update?.status !== 'held') {
    labels.push('held');
  }
  if (row.installedByHandspike) {
    labels.push('installed by Handspike');
  }
  return `  ${prefix} ${[row.name, ...row.versions].join(' ')} (${labels.join(', ')})`;
}

/**
 * Each package manager the Agent found, with its warnings and installed items. A Hub or an Agent
 * without mise or apt support reports the managers it knows.
 */
function describePackages(packages: StateAnswer['packages']): string[] {
  const lines: string[] = [];
  if (packages?.installed) {
    if (packages.otherOwner) {
      lines.push('Warning: another account owns Homebrew. Handspike leaves ownership unchanged.');
    }
    if (!packages.writable) {
      lines.push(
        'Homebrew is not writable. Ask the operator to grant write access or change ownership.',
      );
    }
    lines.push(...packages.rows.map((row) => packageLine(`brew ${row.kind}`, row)));
  }
  const mise = packages?.mise;
  if (mise?.installed) {
    if (!mise.writable) {
      lines.push(
        "mise's folders are not writable. Ask the operator to grant the managed account write access to them.",
      );
    }
    lines.push(...mise.rows.map((row) => packageLine('mise', row)));
  }
  const apt = packages?.apt;
  if (apt?.installed) {
    lines.push(
      apt.refreshedAt === null
        ? 'apt has no package index on the Node, so every update is unknown.'
        : `apt package index last refreshed at ${apt.refreshedAt}.`,
    );
    if (apt.interrupted) {
      lines.push(
        'dpkg reports that an earlier run was interrupted. Run sudo dpkg --configure -a on the Node.',
      );
    } else if (apt.unfinished?.length) {
      lines.push(`${describeUnfinished(apt.unfinished)}.`);
    }
    lines.push(
      ...apt.rows.map((row) =>
        packageLine('apt', row, apt.refreshedAt === null ? 'unknown' : 'known'),
      ),
    );
  }
  return lines;
}

/** The summary as lines for a person. */
export function describeState(state: StateAnswer): string[] {
  const { lastReport, node } = state;
  const lines =
    lastReport === null
      ? [`${node} has never reported.`]
      : [
          `${node} last reported at ${lastReport.heardAt}: Agent ${lastReport.versions.agent}, ${lastReport.platform ?? 'no platform'}, every ${String(lastReport.intervalSeconds)} s.`,
          ...(lastReport.problem === undefined ? [] : [`Report problem: ${lastReport.problem}`]),
        ];
  const outcomes = ['ok', 'failed', 'missing', 'unreadable'] as const;
  const captures = outcomes.flatMap((outcome) => {
    const providers = state.providers.filter((each) => each.outcome === outcome);
    return providers.length === 0
      ? []
      : [`${outcome}: ${providers.map(({ provider }) => provider).join(', ')}`];
  });
  lines.push(`Latest captures: ${captures.join('; ')}.`);
  if (state.networkHold !== undefined) {
    lines.push(
      `${describeNetworkHold(state.networkHold)} Until then every apply and automatic package upgrade waits.`,
    );
  }
  lines.push(state.behind === null ? `${node} is not behind.` : describeBehind(state.behind));
  // A Node behind for its version already names the update in why it is behind.
  if (state.update !== undefined && state.behind?.detail.includes(state.update.detail) !== true) {
    lines.push(`Update: ${state.update.detail}`);
  }
  if (state.unscheduledJobs !== undefined && state.unscheduledJobs.length > 0) {
    lines.push(
      `No schedule starts these jobs: ${state.unscheduledJobs.join(', ')}. Review the plan and apply again.`,
    );
  }
  lines.push(...describeDrift(state.drift));
  lines.push(...describePackages(state.packages));
  if (state.runs.length > 0) {
    lines.push(
      `Latest runs (${String(state.runs.length)}):`,
      ...state.runs.map(
        ({ counts, endedAt, outcome, run, reason }) =>
          `  ${run} ${outcome}${reason ? ` (${reason.replaceAll('-', ' ')})` : ''}${endedAt === undefined ? ', not ended' : `, ended ${endedAt}`}: ${String(counts.completed)} completed, ${String(counts.failed)} failed, ${String(counts.skipped)} skipped, ${String(counts.other)} not ended`,
      ),
    );
  }
  return lines;
}

/** A run as lines for a person: how its call ended, and each operation's status. */
export function describeRun(record: RunRecord): string[] {
  const ended = record.endedAt === undefined ? 'not ended' : `ended ${record.endedAt}`;
  return [
    `Run ${record.run} of ${record.node}: ${record.outcome}, ${ended}.`,
    ...record.operations.map((operation) => `  ${describeOperationChange(operation, new Map())}`),
  ];
}

export const stateOnHub: ActionHandler<typeof stateCommand> = async ({
  options,
  out,
  provided,
}) => {
  const { client } = provided.hub;
  if (options.run !== undefined) {
    const record = await client.run(options.run);
    await out.results(record);
    await out.info(describeRun(record).join('\n'));
    return;
  }
  const state = await client.state();
  await out.results(state);
  await out.info(describeState(state).join('\n'));
};
