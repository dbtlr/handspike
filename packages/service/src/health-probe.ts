import { healthAnswerSchema } from '@handspike/api/health.js';
import type { HealthAnswer } from '@handspike/api/health.js';
import { healthPath } from '@handspike/api/paths.js';
import type { ServiceDetail } from '@loomcli/plugins/service';

import { parseListen } from './listen.js';

// A wildcard address cannot be called; its loopback is the same program.
function healthUrl(listen: string): string {
  const { hostname, port } = parseListen(listen);
  const loopbacks: Record<string, string> = { '0.0.0.0': '127.0.0.1', '::': '::1' };
  const callable = loopbacks[hostname] ?? hostname;
  const authority = callable.includes(':') ? `[${callable}]` : callable;
  return `http://${authority}:${port}${healthPath}`;
}

const displayName = (program: HealthAnswer['program']): string =>
  program === 'hub' ? 'Hub' : 'Agent';

/**
 * Asks the program at `listen` for its health, and reports the answer as a `health` row. It says
 * so when a program other than `program` answers there, and gives the reason when nothing does.
 */
export async function probeHealth({
  listen,
  program,
  signal,
}: {
  /** The address to ask, as `host:port`. */
  readonly listen: string;
  /** The program that should answer there. */
  readonly program: HealthAnswer['program'];
  readonly signal: AbortSignal;
}): Promise<readonly ServiceDetail[]> {
  const name = 'health';
  try {
    const response = await fetch(healthUrl(listen), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    const answer = healthAnswerSchema.parse(await response.json());
    if (answer.program !== program) {
      return [
        {
          name,
          value: `not the ${displayName(program)}: ${answer.program === 'agent' ? 'an' : 'a'} ${answer.program} answered at that address`,
        },
      ];
    }
    return [
      {
        name,
        value:
          answer.status === 'ok'
            ? `ok, ${program} ${answer.version}`
            : `unavailable, ${program} ${answer.version}: ${answer.cause}`,
      },
    ];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [{ name, value: `no answer: ${reason}` }];
  }
}
