import type { PlanView, RunRecord } from '@handspike/api/requests.js';
import { sudoPasswordSchema } from '@handspike/api/sudo.js';
import { FatalError, EX_USAGE, provider } from '@loomcli/core';
import type { Host, Provider } from '@loomcli/core';
import { mcpInput } from '@loomcli/plugins/mcp/extension';

export const previewSudoOption = {
  description: 'Show the plan and digest for an authorized apply without reading a password.',
  type: 'boolean',
} as const;

export const approveJobsOption = {
  description:
    'Approve recurring commands as another account. Preview with --sudo --approve-jobs, then apply with --approve-jobs --digest <digest> --sudo-stdin --yes.',
  type: 'boolean',
} as const;

export const sudoOption = {
  description: 'Read one sudo password from a pipe for this run. Requires --yes.',
  extensions: [mcpInput({ exclude: true })],
  type: 'boolean',
} as const;

export const source: Provider<'source', 'argv' | 'name'> = provider('source', {
  load: async () => ({ default: ({ invokedBy }) => invokedBy }),
});

export class SudoInputError extends FatalError {
  constructor(message: string) {
    super(message);
    this.name = 'SudoInputError';
  }
  static override readonly code = 'sudo-input';
  static override readonly exitCode = EX_USAGE;
}
export class NeedsSudoError extends FatalError {
  constructor(message: string) {
    super(message);
    this.name = 'NeedsSudoError';
  }
  static override readonly code = 'needs-sudo';
  static override readonly exitCode = 80;
}
export class PasswordRefusedError extends FatalError {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordRefusedError';
  }
  static override readonly code = 'sudo-password-refused';
  static override readonly exitCode = 81;
}

export async function passwordFrom(host: Host, byName: boolean, yes: boolean | undefined) {
  if (byName || !yes || host.terminal.stdin.isTTY) {
    throw new SudoInputError('Pipe one password to the command line with --sudo-stdin --yes.');
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of host.stdin) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 257) {
        break;
      }
      chunks.push(bytes);
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Buffer.concat(chunks))
      .replace(/\r?\n$/u, '');
    const parsed = sudoPasswordSchema.safeParse(text);
    if (size <= 257 && parsed.success) {
      return parsed.data;
    }
  } catch {
    // Do not include stream diagnostics or a rejected value in a failure.
  }
  throw new SudoInputError(
    'Pipe one nonempty UTF-8 password of at most 255 bytes to --sudo-stdin --yes.',
  );
}

export const cliNext = 'handspike apply --sudo-stdin --yes';

// The plan without sudo has a different digest. Never suggest reusing it.
export function sudoCommand(plan: Pick<PlanView, 'approveJobs'>, next: string) {
  return plan.approveJobs
    ? `${next} --approve-jobs --digest '<digest from plan --sudo --approve-jobs>'`
    : next;
}

export function sudoOutcome(plan: PlanView, record?: RunRecord, next = cliNext) {
  if (record?.operations.some((op) => op.reason === 'sudo-password-refused')) {
    return { reason: 'sudo-password-refused' as const };
  }
  if (
    (!plan.sudo && plan.held.some((op) => op.needsSudo)) ||
    record?.operations.some((op) => op.reason === 'needs-sudo')
  ) {
    return { next: sudoCommand(plan, next), reason: 'needs-sudo' as const };
  }
  return {};
}
export function failForSudo(result: ReturnType<typeof sudoOutcome>) {
  if (result.reason === 'sudo-password-refused') {
    throw new PasswordRefusedError('sudo password refused. No operation started.');
  }
  if (result.reason === 'needs-sudo') {
    throw new NeedsSudoError(`This Node needs sudo. Pipe the password to ${result.next}`);
  }
}
