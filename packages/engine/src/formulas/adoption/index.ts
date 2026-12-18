import type { Formula } from '../../formula/formula.js';
import { accessAccount } from './account.js';
import { accessAuthorizedKey } from './authorized-key.js';
import { accessAuthorizedKeys } from './authorized-keys.js';
import { accessLogin, accessNoPasswordlessSudo } from './checks.js';
import { agentExpectedAttempt } from './expected-attempt.js';
import { agentLingering } from './lingering.js';
import { agentPairing } from './pairing.js';
import { agentService } from './service.js';
import { agentStopped } from './stopped.js';
import { accessSudo } from './sudo.js';

/**
 * These formulas run over SSH during adoption and reinstall. They belong to the Hub,
 * so the Agent excludes them from `builtInFormulas` and its reports.
 */
export const adoptionFormulas: ReadonlyMap<string, Formula> = new Map(
  [
    accessAccount,
    accessAuthorizedKeys,
    accessAuthorizedKey,
    accessSudo,
    accessLogin,
    accessNoPasswordlessSudo,
    agentLingering,
    agentStopped,
    agentPairing,
    agentService,
    agentExpectedAttempt,
  ].map((f): [string, Formula] => [f.name, f as Formula]),
);
