import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';

import { probeHealth } from '@handspike/service/health-probe.js';
import { parseListen } from '@handspike/service/listen.js';
import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail, ServiceSettings } from '@loomcli/plugins/service';

import { databasePathFrom, defaultListen, servingNames } from './actions/serve.js';
import { storedTrustAnchor } from './store/trust-anchor.js';

// The Hub as a per-user service of the platform: what its unit carries from the installing
// host, and how `service status` asks the running Hub for its health. The Hub serves only TLS
// (ADR-0053), so the probe asks over HTTPS and verifies the Hub by the trust anchor its store holds.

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
 * The certificate of the trust anchor the store of the Hub's database at `path` holds, read without
 * changing the database, or why there is none to verify the Hub by.
 */
function anchorToProbe(path: string): { readonly anchor: string } | { readonly none: string } {
  let database: Database;
  try {
    database = new Database(path, { readonly: true, strict: true });
  } catch {
    return { none: `the Hub has no database at ${path}, so it has never served` };
  }
  try {
    const anchor = storedTrustAnchor(database);
    return anchor === undefined
      ? { none: 'the Hub has never served, so its store holds no trust anchor to verify it by' }
      : { anchor: anchor.certificate };
  } catch (error) {
    return { none: error instanceof Error ? error.message : String(error) };
  } finally {
    database.close();
  }
}

/**
 * Asks the running Hub for its health, at the address the status host's environment names, over
 * HTTPS verified by the trust anchor its store holds and the first name it serves as, and reports
 * the answer as a `health` row. A Hub whose store holds no anchor has never served, and is not
 * asked.
 */
export async function probeHub({
  host,
  signal,
}: {
  readonly host: Pick<ProbeContext['host'], 'cwd' | 'env'>;
  readonly signal: AbortSignal;
}): Promise<readonly ServiceDetail[]> {
  const listen = host.env.HANDSPIKE_HUB_LISTEN || defaultListen;
  const given = (host.env.HANDSPIKE_HUB_NAMES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  let found: ReturnType<typeof anchorToProbe>;
  let name: string | undefined;
  try {
    // The database and the names as `serve` reads them from the same environment.
    found = anchorToProbe(databasePathFrom(host, host.env.HANDSPIKE_HUB_DATABASE || undefined));
    [name] = servingNames(given, parseListen(listen).hostname);
  } catch (error) {
    return [
      {
        name: 'health',
        value: `no answer: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
  if ('none' in found) {
    return [{ name: 'health', value: `no answer: ${found.none}` }];
  }
  return probeHealth({
    listen,
    program: 'hub',
    signal,
    tls: { anchor: found.anchor, name: name ?? '' },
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
