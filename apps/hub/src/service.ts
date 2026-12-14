import { resolve } from 'node:path';

import { probeHealth } from '@handspike/service/health-probe.js';
import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail, ServiceSettings } from '@loomcli/plugins/service';

import { defaultListen } from './actions/serve.js';

// The Hub as a per-user service of the platform: what its unit carries from the installing
// host, and how `service status` asks the running Hub for its health.

/** The unit's reverse-DNS name. */
const serviceLabel = 'dev.handspike.hub';

/** The file the unit writes the Hub's console output to, relative to the home it runs from. */
const serviceOutput = '.local/state/handspike-hub/hub.log';

/** The variables the unit passes to `serve`, each only when the installing host sets it. */
const passedVariables = [
  'HANDSPIKE_HUB_LISTEN',
  'HANDSPIKE_HUB_NAMES',
  'HANDSPIKE_HUB_DATABASE',
  'HANDSPIKE_HUB_FLEET',
  'XDG_STATE_HOME',
  'HOME',
];

/**
 * The unit's environment: the installing host's value of each variable `serve` reads, when set. A
 * relative `HANDSPIKE_HUB_DATABASE` or `HANDSPIKE_HUB_FLEET` is made absolute from the installing
 * host's working folder, since the unit runs from another.
 */
export function serviceEnvironment(host: Pick<Host, 'cwd' | 'env'>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of passedVariables) {
    const value = host.env[name];
    if (value !== undefined && value !== '') {
      environment[name] = value;
    }
  }
  for (const name of ['HANDSPIKE_HUB_DATABASE', 'HANDSPIKE_HUB_FLEET']) {
    const value = environment[name];
    if (value !== undefined) {
      environment[name] = resolve(host.cwd, value);
    }
  }
  return environment;
}

/**
 * Asks the running Hub for its health, at the address the status host's environment names, and
 * reports the answer as a `health` row.
 */
export function probeHub({
  host,
  signal,
}: Pick<ProbeContext, 'host' | 'signal'>): Promise<readonly ServiceDetail[]> {
  return probeHealth({
    listen: host.env.HANDSPIKE_HUB_LISTEN || defaultListen,
    program: 'hub',
    signal,
  });
}

/** What the Hub tells Loom's service plugin. */
export const hubService: ServiceSettings = {
  environment: serviceEnvironment,
  label: serviceLabel,
  // launchd discards a unit's console output, so without a file a start that `serve` refuses,
  // such as for a newer database or a port in use, would leave no trace on macOS. The path is
  // relative to the home the unit runs from; `service install` makes its folder.
  output: serviceOutput,
  probe: probeHub,
  run: ['serve'],
};
