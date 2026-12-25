import { Application, Command } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import type { MockFacts, ProgramAnswer } from '@loomcli/testing';

// For tests only: a run's real host over a mock process, whose child programs a script answers, so
// no test runs launchctl, systemctl, loginctl, sudo, or dscl.

/** Answers one call, written as the command and its words joined by spaces; a throw is a program that could not start. */
export type Script = (call: string) => ProgramAnswer | Promise<ProgramAnswer>;

/** The programs the Agent's service code may start. Any other program fails the test. */
const scripted = ['dscl', 'launchctl', 'loginctl'] as const;

/**
 * A host as a run sees it, from the facts given, and the list of calls its programs received in
 * order. The script answers every call; without one, each answers exit 0 with no output.
 */
export async function mockHost(
  facts: Omit<MockFacts, 'programs'>,
  script: Script = () => ({}),
): Promise<{
  readonly host: Host;
  readonly calls: string[];
  /** The process behind the host, whose `waited` lists each wait; a wait ends at once. */
  readonly mock: ReturnType<typeof mockProcess>;
}> {
  const calls: string[] = [];
  const programs = Object.fromEntries(
    scripted.map((name) => [
      name,
      ({ args }: { readonly args: readonly string[] }) => {
        const call = [name, ...args].join(' ');
        calls.push(call);
        return script(call);
      },
    ]),
  );
  let captured: Host | undefined;
  const capture = new Application('mock-host', {
    description: 'Capture a host for a test.',
  }).command(
    new Command('capture', { description: 'Capture the run host.' }).action(({ host }) => {
      captured = host;
    }),
  );
  const mock = mockProcess({ ...facts, argv: ['capture'], programs });
  await capture.run({ process: mock });
  if (captured === undefined) {
    throw new Error('The mock run did not reach its action.');
  }
  return { calls, host: captured, mock };
}
