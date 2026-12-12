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
 * The formulas the Hub carries out over SSH to make a machine a Node (ADR-0033), and to reinstall
 * its Agent (ADR-0040 step 2), by name. They are
 * not the Agent's own formulas (`builtInFormulas`): the Agent neither holds nor reports them.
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
