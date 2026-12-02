// Quoting for a POSIX shell (ADR-0045): `ssh` hands the far machine one command line, which the
// login account's shell splits into words. Each word is single-quoted, so it reaches the program
// as written, whatever it holds.

/** One word, single-quoted for a POSIX shell. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

/** A command line that a POSIX shell splits back into exactly these words. */
export function shellCommand(words: readonly string[]): string {
  return words.map(shellQuote).join(' ');
}
