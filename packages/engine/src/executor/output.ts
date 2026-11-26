import type { RunResult } from './executor.js';

/** The last lines of a failed program's output, enough to see why without the whole log. */
export function errorLines(result: RunResult): string {
  const lines = `${result.stderr}\n${result.stdout}`.trim().split('\n').filter(Boolean);
  // Tools such as brew print their error, then the rollback; the error line is the one worth showing.
  const errors = lines.filter((l) => /^(error|fatal)\b|^Error:/i.test(l.trim()));
  return (errors.length > 0 ? errors : lines.slice(-3)).join(' / ') || `exit ${result.code}`;
}
