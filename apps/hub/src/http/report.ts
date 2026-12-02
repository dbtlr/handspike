import { readBody } from '@handspike/api/read-body.js';
import { reportSchema, verifyChain } from '@handspike/api/report.js';
import type { Report } from '@handspike/api/report.js';

// Reading a report's body at the route (ADR-0043). A body the Hub cannot take is malformed, and
// the answer names the field in one sentence and never echoes a value the Agent sent.

export type ReadReport =
  | { readonly kind: 'report'; readonly report: Report }
  | { readonly kind: 'malformed'; readonly detail: string };

/**
 * Reads `text` as a report: JSON that `reportSchema` accepts, whose entries' digests chain from
 * `after`'s. Anything else is `malformed`, with a sentence naming the first field at fault.
 */
export function readReport(text: string): ReadReport {
  const read = readBody(text, reportSchema, 'The report', 'the Hub');
  if (read.kind === 'malformed') {
    return read;
  }
  const report = read.value;
  const broken = verifyChain(report.after?.digest, report.entries);
  if (broken !== undefined) {
    const index = report.entries.findIndex((entry) => entry.sequence === broken);
    return {
      detail: `\`entries[${index}].digest\` is not the digest of the entry chained to the one before it.`,
      kind: 'malformed',
    };
  }
  return { kind: 'report', report };
}
