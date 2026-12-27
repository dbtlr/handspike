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
