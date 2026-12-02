import { z } from 'zod';

import { childPath } from '../../executor/path.js';
import type { Formula } from '../../formula/formula.js';
import { accountName, mustRun } from './shared.js';

const lingeringInputs = z.strictObject({ account: accountName });

export type LingeringInputs = z.infer<typeof lingeringInputs>;

export type LingeringFound = { lingering: boolean };

/** Where logind records that an account lingers: a file named for it. */
const lingerFolder = '/var/lib/systemd/linger';

/**
 * Lingering for the account the Agent manages, on Linux, so its systemd user manager, and the
 * Agent's unit with it, runs from boot and through logouts (ADR-0033). Carried out as root. It is on
 * when logind's file for the account is there; apply runs `loginctl enable-linger`.
 */
export const agentLingering: Formula<LingeringInputs, LingeringFound> = {
  name: 'agent.lingering',
  version: 1,
  privilege: 'sudo',
  inputs: lingeringInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `loginctl enable-linger ${inputs.account}`,
  async probe(ctx, inputs) {
    const path = childPath(lingerFolder, inputs.account);
    const info = await ctx.executor.stat(path);
    if (info !== null && info.type !== 'file') {
      return {
        known: false,
        reason: `a ${info.type} is at ${path}, not logind's file`,
        findings: { path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    return { known: true, found: { lingering: info !== null } };
  },
  check: (_inputs, found) => found.lingering,
  async apply(ctx, inputs) {
    await mustRun(ctx.executor, 'loginctl', ['enable-linger', inputs.account]);
    return { ok: true, detail: `turned lingering on for ${inputs.account}` };
  },
};
