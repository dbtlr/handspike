import { reportSchema, verifyChain } from '@handspike/api/report.js';
import type { Report } from '@handspike/api/report.js';

// Reading a report's body at the route (ADR-0043). A body the Hub cannot take is malformed, and
// the answer names the field in one sentence and never echoes a value the Agent sent.

/**
 * The most bytes of a report's body the route reads. A report carries at most
 * `maxEntriesPerReport` entries, so a few MiB is ample; a larger body is refused unread.
 */
export const maxReportBytes = 4 * 1024 * 1024;

export type ReadReport =
  | { readonly kind: 'report'; readonly report: Report }
  | { readonly kind: 'malformed'; readonly detail: string };

// Writes a field's path as code would, such as `entries[1].digest`.
function fieldName(path: readonly PropertyKey[]): string {
  return path
    .map((segment, index) => {
      if (typeof segment === 'number') {
        return `[${segment}]`;
      }
      return index === 0 ? String(segment) : `.${String(segment)}`;
    })
    .join('');
}

/**
 * Reads `text` as a report: JSON that `reportSchema` accepts, whose entries' digests chain from
 * `after`'s. Anything else is `malformed`, with a sentence naming the first field at fault.
 */
export function readReport(text: string): ReadReport {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { detail: 'The body is not JSON.', kind: 'malformed' };
  }
  const parsed = reportSchema.safeParse(body);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue?.path ?? [];
    const field = path.length === 0 ? 'The report' : `\`${fieldName(path)}\``;
    const detail =
      issue?.code === 'unrecognized_keys'
        ? `${field} holds a field the Hub does not know.`
        : `${field} is missing or not valid.`;
    return { detail, kind: 'malformed' };
  }
  const report = parsed.data;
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
