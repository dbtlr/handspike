import { healthAnswerSchema } from '@handspike/api/health.js';
import { healthPath } from '@handspike/api/paths.js';
import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail } from '@loomcli/plugins/service';

import { parseListen } from './actions/serve.js';

// The Hub as a per-user service of the platform: what its unit carries from the installing
// host, and how `service status` asks the running Hub for its health.

/** The unit's reverse-DNS name. */
export const serviceLabel = 'dev.handspike.hub';

/** The address the Hub listens on when `HANDSPIKE_HUB_LISTEN` is not set, as `serve` declares. */
const defaultListen = '127.0.0.1:7420';

/** The variables the unit passes to `serve`, each only when the installing host sets it. */
const passedVariables = [
  'HANDSPIKE_HUB_LISTEN',
  'HANDSPIKE_HUB_DATABASE',
  'XDG_STATE_HOME',
  'HOME',
];

/** The unit's environment: the installing host's value of each variable `serve` reads, when set. */
export function serviceEnvironment(host: Pick<Host, 'env'>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of passedVariables) {
    const value = host.env[name];
    if (value !== undefined && value !== '') {
      environment[name] = value;
    }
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
