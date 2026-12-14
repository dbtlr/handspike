import { isIPv4, isIPv6 } from 'node:net';

import { EX_USAGE, FatalError } from '@loomcli/core';

/** The `--listen` value is not `host:port`. */
export class InvalidListenError extends FatalError {
  static override readonly code = 'invalid-listen';
  static override readonly exitCode = EX_USAGE;

  constructor(value: string) {
    super(
      `The listen address ${JSON.stringify(value)} is not host:port with a port from 0 to 65535, such as 127.0.0.1:7420 or [::1]:7420.`,
    );
    this.name = 'InvalidListenError';
  }
}

/** Splits `host:port`, with an IPv6 host in brackets. */
export function parseListen(value: string): { hostname: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
  const hostname = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (hostname === undefined || port > 65_535) {
    throw new InvalidListenError(value);
  }
  return { hostname, port };
}

/**
 * Whether a `parseListen` host is a loopback address: an IPv4 address in `127.0.0.0/8` in dotted
 * decimal, the IPv6 address `::1` in any form, or the name `localhost`. The Agent's listener takes
 * only these (ADR-0054); the Hub's takes any address.
 */
export function isLoopbackHost(hostname: string): boolean {
  if (hostname.toLowerCase() === 'localhost') {
    return true;
  }
  if (isIPv4(hostname)) {
    return hostname.startsWith('127.');
  }
  const bracketed = `http://[${hostname}]`;
  return isIPv6(hostname) && URL.canParse(bracketed) && new URL(bracketed).hostname === '[::1]';
}
