import { down, status, up } from './index.ts';
import { isMachineKind, MACHINE_KINDS } from './machines.ts';
import type { MachineKind } from './machines.ts';
import { formatRig } from './report.ts';

const USAGE = `usage: rig up [--only ${MACHINE_KINDS.join('|')}]... | rig status | rig down [--guest <name>]\n`;

export type CliCommand =
  | { command: 'up'; only: MachineKind[] }
  | { command: 'status' }
  | { command: 'down'; guest?: string };

export class UsageError extends Error {
  override name = 'UsageError';
}

/**
 * Read the rig's command line: a command, for `up` any number of `--only <kind>`, and for `down` at
 * most one `--guest <name>`, so that no call removes several test machines of others.
 */
export function parseArgs(args: readonly string[]): CliCommand {
  const [command, ...rest] = args;
  if (command === 'status') {
    if (rest.length > 0) {
      throw new UsageError('status takes no arguments');
    }
    return { command };
  }
  if (command === 'down') {
    const [flag, guest, ...extra] = rest;
    if (flag === undefined) {
      return { command };
    }
    if (flag !== '--guest' || guest === undefined || guest === '' || extra.length > 0) {
      throw new UsageError('down takes only --guest and the name of one test machine');
    }
    return { command, guest };
  }
  if (command !== 'up') {
    throw new UsageError(command === undefined ? 'no command given' : `unknown command ${command}`);
  }

  const only: MachineKind[] = [];
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag !== '--only') {
      throw new UsageError(`unknown option ${flag}`);
    }
    if (value === undefined || !isMachineKind(value)) {
      throw new UsageError(`--only takes one of ${MACHINE_KINDS.join(', ')}`);
    }
    only.push(value);
  }
  return { command: 'up', only };
}

async function main(args: readonly string[]): Promise<number> {
  let parsed: CliCommand;
  try {
    parsed = parseArgs(args);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }

  const cwd = process.cwd();
  switch (parsed.command) {
    case 'up': {
      process.stdout.write(formatRig(await up({ only: parsed.only }), cwd));
      return 0;
    }
    case 'status': {
      const rig = await status();
      process.stdout.write(rig === null ? 'No test rig runs.\n' : formatRig(rig, cwd));
      return 0;
    }
    case 'down': {
      const { removed } = await down(parsed.guest === undefined ? {} : { guest: parsed.guest });
      process.stdout.write(
        removed.length === 0
          ? 'This checkout has no test machine to remove.\n'
          : `Removed ${removed.join(', ')}.\n`,
      );
      return 0;
    }
    default: {
      const exhaustive: never = parsed;
      return exhaustive;
    }
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
