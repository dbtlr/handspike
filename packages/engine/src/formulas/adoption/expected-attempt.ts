import { z } from 'zod';

import { childPath } from '../../executor/path.js';
import type { Formula } from '../../formula/formula.js';
import { absolutePath, mustRun } from './shared.js';

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const expectedAttemptInputs = z.strictObject({
  /** The Agent's binary, just put in place at the Hub's version. */
  agent: absolutePath,
  /** The Agent's state folder, which holds the update record. */
  state: absolutePath,
  /** The attempt identity the Agent's next start is to complete (ADR-0041). */
  attempt: z.string().regex(lowercaseUuid),
});

export type ExpectedAttemptInputs = z.infer<typeof expectedAttemptInputs>;

/** The attempt the update record expects, or null when it expects none it can read. */
export type ExpectedAttemptFound = { expected: string | null };

/** The update record's file in the Agent's state folder, whose shape never changes (ADR-0041). */
const updateRecordName = 'update.json';

// The attempt `update.json` expects, read leniently as every reader of the record does: anything
// it cannot read is no attempt.
function expectedOf(bytes: Uint8Array | null): string | null {
  if (bytes === null) {
    return null;
  }
  try {
    const record: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const parsed = z.object({ expected: z.object({ attempt: z.string() }) }).safeParse(record);
    return parsed.success ? parsed.data.expected.attempt : null;
  } catch {
    return null;
  }
}

/**
 * The attempt the Agent's next start is to complete, recorded during the reinstall of ADR-0040
 * step 2: after both binaries are in place and the service is stopped, and before the service
 * starts. Carried out as the account the Agent manages. It holds when the update record expects the
 * attempt; apply runs the Agent binary's hidden `expect-attempt` command, which is at the Hub's own
 * version since the reinstall just placed it, and which refuses while the Agent still holds its
 * state folder.
 */
export const agentExpectedAttempt: Formula<ExpectedAttemptInputs, ExpectedAttemptFound> = {
  name: 'agent.expected-attempt',
  version: 1,
  privilege: 'user',
  inputs: expectedAttemptInputs,
  subject: (inputs) => inputs.attempt,
  describe: (inputs) => `record attempt ${inputs.attempt} for the Agent's next start`,
  async probe(ctx, inputs) {
    const bytes = await ctx.executor.readFile(childPath(inputs.state, updateRecordName));
    return { known: true, found: { expected: expectedOf(bytes) } };
  },
  check: (inputs, found) => found.expected === inputs.attempt,
  async apply(ctx, inputs) {
    await mustRun(ctx.executor, inputs.agent, [
      'expect-attempt',
      inputs.attempt,
      '--state',
      inputs.state,
    ]);
    return { ok: true, detail: `recorded attempt ${inputs.attempt}` };
  },
};
