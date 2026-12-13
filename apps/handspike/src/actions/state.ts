import { describeBehind, describeOperationChange } from '@handspike/api/describe.js';
import type { RunRecord, StateAnswer } from '@handspike/api/requests.js';
import type { ActionHandler } from '@loomcli/core';

import type { stateCommand } from '../commands/state.js';

// `handspike state`: what the Hub holds about this Node, or one of its runs (ADR-0046).

/** What `state` writes to stdout: the Hub's summary of the Node, or the run `--run` names. */
export type StateResult = StateAnswer | RunRecord;

const plural = (count: number): string => `${String(count)} ${count === 1 ? 'thing' : 'things'}`;

/** What the Hub holds of the Node's drift (ADR-0043) as lines for a person. */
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
  lines.push(state.behind === null ? `${node} is not behind.` : describeBehind(state.behind));
  lines.push(...describeDrift(state.drift));
  const packages = state.packages;
  if (packages?.installed) {
    if (packages.otherOwner) {
      lines.push('Warning: another account owns Homebrew. Handspike leaves ownership unchanged.');
    }
    if (!packages.writable) {
      lines.push(
        'Homebrew is not writable. Ask the operator to grant write access or change ownership.',
      );
    }
    for (const row of packages.rows) {
      const labels = [row.declared ? 'declared' : 'undeclared', row.reason];
      if (row.outdated) {
        labels.push('outdated');
      }
      if (row.installedByHandspike) {
        labels.push('installed by Handspike');
      }
      lines.push(
        `  brew ${row.kind} ${[row.name, ...row.versions].join(' ')} (${labels.join(', ')})`,
      );
    }
  }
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
