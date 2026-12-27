export const options = (values: Record<string, string>) =>
  Object.entries(values).flatMap(([name, value]) => ['-o', `${name}=${value}`]);

/**
 * Keeps settings that an operator made for a tunnel from detaching ssh, skipping the shell or
 * cutting off its input. OpenSSH 8.7 is the first to know all three.
 */
export const attached = options({
  ForkAfterAuthentication: 'no',
  SessionType: 'default',
  StdinNull: 'no',
});

// Lines that tell how a connection went, and never why it failed. The count of mistakes in a settings
// file comes after the lines that say where they are.
const progress =
  /^(?:debug\d: |OpenSSH_|Authenticated |Transferred: |Bytes per second: |Disconnected from |.+: terminating, \d+ bad configuration)/u;

/** The last reason ssh gave, without anything in it that could act on a terminal. */
export function lastWords(log: string): string {
  const said = log
    .split('\n')
    .filter((line) => !progress.test(line))
    .map((line) => line.replaceAll(/\p{Cc}/gu, '').trim())
    // A mistake in a settings file is quoted, whatever was pasted there. Its place is enough.
    .map((line) => line.replace(/^(.+? line \d+): .*$/u, '$1'))
    .findLast(Boolean);
  return said === undefined ? '' : ` SSH said: ${said}`;
}
