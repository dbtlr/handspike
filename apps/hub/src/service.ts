import { resolve } from 'node:path';

import { healthAnswerSchema } from '@handspike/api/health.js';
import { healthPath } from '@handspike/api/paths.js';
import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail, ServiceSettings } from '@loomcli/plugins/service';

import { defaultListen, parseListen } from './actions/serve.js';

// The Hub as a per-user service of the platform: what its unit carries from the installing
// host, and how `service status` asks the running Hub for its health.

/** The unit's reverse-DNS name. */
const serviceLabel = 'dev.handspike.hub';

/** The file the unit writes the Hub's console output to, relative to the home it runs from. */
const serviceOutput = '.local/state/handspike-hub/hub.log';

/** The variables the unit passes to `serve`, each only when the installing host sets it. */
const passedVariables = [
  'HANDSPIKE_HUB_LISTEN',
  'HANDSPIKE_HUB_DATABASE',
  'XDG_STATE_HOME',
  'HOME',
];

/**
 * The unit's environment: the installing host's value of each variable `serve` reads, when set. A
 * relative `HANDSPIKE_HUB_DATABASE` is made absolute from the installing host's working folder,
 * since the unit runs from another.
 */
export function serviceEnvironment(host: Pick<Host, 'cwd' | 'env'>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of passedVariables) {
    const value = host.env[name];
    if (value !== undefined && value !== '') {
      environment[name] = value;
    }
  }
  if (environment.HANDSPIKE_HUB_DATABASE !== undefined) {
    environment.HANDSPIKE_HUB_DATABASE = resolve(host.cwd, environment.HANDSPIKE_HUB_DATABASE);
  }
  return environment;
}

// A wildcard address cannot be called; its loopback is the same Hub.
function healthUrl(listen: string): string {
  const { hostname, port } = parseListen(listen);
  const loopbacks: Record<string, string> = { '0.0.0.0': '127.0.0.1', '::': '::1' };
  const callable = loopbacks[hostname] ?? hostname;
  const authority = callable.includes(':') ? `[${callable}]` : callable;
  return `http://${authority}:${port}${healthPath}`;
}

/**
 * Asks the running Hub for its health, at the address the status host's environment names, and
 * reports the answer as a `health` row.
 */
export async function probeHealth({
  host,
  signal,
}: Pick<ProbeContext, 'host' | 'signal'>): Promise<readonly ServiceDetail[]> {
  const name = 'health';
  try {
    const url = healthUrl(host.env.HANDSPIKE_HUB_LISTEN || defaultListen);
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    const answer = healthAnswerSchema.parse(await response.json());
    if (answer.program !== 'hub') {
      return [{ name, value: `not the Hub: an ${answer.program} answered at that address` }];
    }
    return [
      {
        name,
        value:
          answer.status === 'ok'
            ? `ok, hub ${answer.version}`
            : `unavailable, hub ${answer.version}: ${answer.cause}`,
      },
    ];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [{ name, value: `no answer: ${reason}` }];
  }
}

/** What the Hub tells Loom's service plugin. */
export const hubService: ServiceSettings = {
  environment: serviceEnvironment,
  label: serviceLabel,
  // launchd discards a unit's console output, so without a file a start that `serve` refuses,
  // such as for a newer database or a port in use, would leave no trace on macOS. The path is
  // relative to the home the unit runs from; `service install` makes its folder.
  output: serviceOutput,
  probe: probeHealth,
  run: ['serve'],
};
