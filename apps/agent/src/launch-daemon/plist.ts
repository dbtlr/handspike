import { join } from 'node:path';

import { EX_USAGE, FatalError } from '@loomcli/core';

// The Agent's LaunchDaemon on macOS: a launchd job in the `system` domain that runs as the account
// the Agent manages, so it starts at boot with nobody logged in, and keeps running through logouts,
// without root. Loom's service plugin offers only a launchd agent in the console user's `gui/<uid>`
// domain, which starts at login and stops at logout; the plugin exposes no seam to replace its
// macOS backend, so the Agent writes and drives this job itself. Once proven, it is offered to Loom
// as a feature of its service plugin.
//
// Root writes the job's file, the log folder below, and the account's log file in it, all outside
// the account's home, and never creates, opens, changes the owner or mode of, or follows a link in
// anything under that home. The Agent makes its own state folder at its first start, as the
// account.

/** The folder launchd reads system daemons from. Only root may write to it. */
export const launchDaemonsFolder = '/Library/LaunchDaemons';

/**
 * The folder the daemon's console output goes to, one file per account, `daemonLogPath(account)`.
 * Root owns the folder and only root may write it, so the account can plant nothing in it, such as
 * a link to a file root would then write. launchd opens `StandardOutPath` as the job's `UserName`,
 * not as root, so that account cannot create its file here: the install makes it beforehand, as
 * root, owned by the account at mode 0600 (`installDaemon` in `./manage.ts`). Without the file, the
 * job fails to start, and launchd reports exit 78.
 */
export const daemonLogFolder = '/Library/Logs/handspike-agent';

/** The job's file: the label with `.plist`, in `launchDaemonsFolder`. */
export function daemonPath(label: string): string {
  return join(launchDaemonsFolder, `${label}.plist`);
}

/**
 * The start of the name of a temporary file the install writes the job's file through, in
 * `launchDaemonsFolder`. It does not end in `.plist`, so launchd never loads a leftover.
 */
export function daemonTemporaryPrefix(label: string): string {
  return `${label}.plist.tmp-`;
}

/** The daemon's console output file for one account. */
export function daemonLogPath(account: string): string {
  return join(daemonLogFolder, `${account}.log`);
}

/** The resolved values the job's file is written from. */
export type DaemonValues = {
  /** The job's label, the Loom unit's label. */
  readonly label: string;
  /** The program and its words, such as the Agent binary's absolute path and `serve`. */
  readonly words: readonly [string, ...string[]];
  /** The account the job runs as: the account the Agent manages, never root. */
  readonly account: string;
  /** That account's home folder, from its directory record. The job runs from it. */
  readonly home: string;
  /**
   * The variables the job sets, each name once: `HOME`, `USER`, and `LOGNAME` from the account's
   * record, `HANDSPIKE_AGENT_STATE` as an absolute path, and `HANDSPIKE_AGENT_LISTEN`, both always.
   * They never hold a secret, since the file is readable by every account.
   */
  readonly environment: readonly (readonly [name: string, value: string])[];
};

/**
 * The job's property list, the keys Loom's `launchdPlist` writes for its launchd agent with the keys
 * a daemon that runs as an account needs:
 *
 * - `Label`, `ProgramArguments`, `WorkingDirectory` (the home), `RunAtLoad` true, `KeepAlive` true,
 *   `ThrottleInterval` 10, and `EnvironmentVariables`, as Loom writes them.
 * - `UserName` (the account) and `InitGroups` true, so the job runs as the account with its groups.
 * - `StandardOutPath` and `StandardErrorPath`: `daemonLogPath(account)`.
 * - `Umask` 63 (octal 077), so every file the Agent makes is the account's alone. The log file is
 *   not launchd's to make: the install makes it at mode 0600.
 *
 * Every string is escaped for XML. Throws `UnitValueControlError` for a value that holds a control
 * character, as Loom refuses one in a unit, or any other character outside XML 1.0's `Char`
 * production, such as U+FFFF or a lone surrogate; and throws for an environment name given twice.
 */
export function daemonPlist({ account, environment, home, label, words }: DaemonValues): string {
  const names = environment.map(([name]) => name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`The LaunchDaemon's environment names ${repeated} twice.`);
  }
  if (
    [label, account, home, ...words, ...environment.flat()].some(
      (text) => control.test(text) || notXmlCharacter.test(text),
    )
  ) {
    throw new UnitValueControlError();
  }
  const log = string(daemonLogPath(account));
  const sorted = environment.toSorted(([left], [right]) =>
    left < right ? -1 : Number(left > right),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  ${string(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...words.map((word) => `    ${string(word)}`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  ${string(home)}`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...sorted.flatMap(([name, value]) => [
      `    <key>${xmlText(name)}</key>`,
      `    ${string(value)}`,
    ]),
    '  </dict>',
    '  <key>UserName</key>',
    `  ${string(account)}`,
    '  <key>InitGroups</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  ${log}`,
    '  <key>StandardErrorPath</key>',
    `  ${log}`,
    '  <key>Umask</key>',
    '  <integer>63</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** A value of a property list as `readPlist` reads it; a dictionary is a `Map`, keyed in order. */
export type PlistValue =
  | boolean
  | number
  | string
  | readonly PlistValue[]
  | ReadonlyMap<string, PlistValue>;

/**
 * Reads a property list written as XML, such as the job's file or a Loom launchd agent, into its
 * value. Gives `undefined` for text that is not one: a malformed document, an unknown element or
 * entity, or a dictionary that names a key twice or leaves one without a value.
 */
export function readPlist(text: string): PlistValue | undefined {
  try {
    const reader = new PlistReader(text);
    reader.open('plist');
    const value = reader.value();
    reader.close('plist');
    reader.end();
    return value;
  } catch (error) {
    if (error instanceof NotAPlistError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * A value of the job's file holds a control character, which neither launchd nor XML can carry, or
 * another character XML 1.0 cannot represent.
 */
export class UnitValueControlError extends FatalError {
  static override readonly code = 'unit-value-control';
  static override readonly exitCode = EX_USAGE;

  constructor() {
    super(
      "The Agent's LaunchDaemon cannot be written because a path, the account, or an environment variable holds a control character or another character XML cannot carry. Remove the character, then install again.",
    );
    this.name = 'UnitValueControlError';
  }
}

const control = /\p{Cc}/u;

// A character outside XML 1.0's `Char` production: U+FFFE, U+FFFF, or a lone surrogate. The
// controls it also leaves out, and the tab, line feed, and carriage return it allows, are `control`'s.
const notXmlCharacter = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;

const entities: Readonly<Record<string, string>> = {
  '"': '&quot;',
  '&': '&amp;',
  "'": '&apos;',
  '<': '&lt;',
  '>': '&gt;',
};

function xmlText(value: string): string {
  return value.replaceAll(/["&'<>]/gu, (character) => entities[character] ?? character);
}

function string(text: string): string {
  return `<string>${xmlText(text)}</string>`;
}

const named: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
};

class NotAPlistError extends Error {
  constructor() {
    super('The text is not a property list.');
    this.name = 'NotAPlistError';
  }
}

function decode(text: string): string {
  return text.replaceAll(/&([^;]*);?/gu, (whole, name: string) => {
    const character = name.startsWith('#') ? characterOf(name) : named[name];
    if (!whole.endsWith(';') || character === undefined) {
      throw new NotAPlistError();
    }
    return character;
  });
}

// The character a numeric reference such as `#13` or `#x0D` names, or `undefined` for none.
function characterOf(reference: string): string | undefined {
  const digits = /^#(?:x(?<hex>[\da-f]+)|(?<decimal>\d+))$/iu.exec(reference)?.groups;
  const code =
    digits?.hex === undefined
      ? Number.parseInt(digits?.decimal ?? '', 10)
      : Number.parseInt(digits.hex, 16);
  return Number.isNaN(code) || code > lastCodePoint ? undefined : String.fromCodePoint(code);
}

/** The last code point Unicode has, U+10FFFF. */
const lastCodePoint = 1_114_111;

type Token =
  | { readonly kind: 'close' | 'empty' | 'open'; readonly name: string }
  | { readonly kind: 'text'; readonly text: string };

// Comments, processing instructions, and the doctype are skipped; an attribute is allowed only on
// an opening tag, such as `<plist version="1.0">`.
const tokenPattern =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z]+)((?:\s+[^\s/>]+="[^"]*")*)\s*(\/?)>|([^<]+)/gy;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  tokenPattern.lastIndex = 0;
  while (tokenPattern.lastIndex < text.length) {
    const match = tokenPattern.exec(text);
    if (match === null) {
      throw new NotAPlistError();
    }
    const [, closing, name, , empty, body] = match;
    if (body !== undefined) {
      tokens.push({ kind: 'text', text: body });
    } else if (name !== undefined) {
      if (closing === '/' && empty === '/') {
        throw new NotAPlistError();
      }
      const kind = closing === '/' ? 'close' : 'open';
      tokens.push({ kind: empty === '/' ? 'empty' : kind, name });
    }
  }
  return tokens;
}

class PlistReader {
  readonly #tokens: Token[];
  #at = 0;

  constructor(text: string) {
    this.#tokens = tokenize(text);
  }

  // Whitespace between elements carries nothing.
  #skipSpace(): void {
    let token = this.#tokens[this.#at];
    while (token?.kind === 'text' && token.text.trim() === '') {
      this.#at += 1;
      token = this.#tokens[this.#at];
    }
  }

  #next(): Token {
    this.#skipSpace();
    const token = this.#tokens[this.#at];
    if (token === undefined) {
      throw new NotAPlistError();
    }
    this.#at += 1;
    return token;
  }

  #peek(): Token | undefined {
    this.#skipSpace();
    return this.#tokens[this.#at];
  }

  open(name: string): void {
    const token = this.#next();
    if (token.kind !== 'open' || token.name !== name) {
      throw new NotAPlistError();
    }
  }

  close(name: string): void {
    const token = this.#next();
    if (token.kind !== 'close' || token.name !== name) {
      throw new NotAPlistError();
    }
  }

  end(): void {
    if (this.#peek() !== undefined) {
      throw new NotAPlistError();
    }
  }

  // The text inside an element just opened, through its closing tag; empty when it holds none.
  #text(name: string): string {
    const token = this.#tokens[this.#at];
    let text = '';
    if (token?.kind === 'text') {
      text = decode(token.text);
      this.#at += 1;
    }
    const closing = this.#tokens[this.#at];
    if (closing?.kind !== 'close' || closing.name !== name) {
      throw new NotAPlistError();
    }
    this.#at += 1;
    return text;
  }

  value(): PlistValue {
    const token = this.#next();
    if (token.kind === 'empty') {
      return emptyValue(token.name);
    }
    if (token.kind !== 'open') {
      throw new NotAPlistError();
    }
    switch (token.name) {
      case 'array': {
        return this.#array();
      }
      case 'dict': {
        return this.#dict();
      }
      case 'date':
      case 'data':
      case 'string': {
        return this.#text(token.name);
      }
      case 'integer': {
        return numberOf(this.#text('integer'), /^[+-]?\d+$/u);
      }
      case 'real': {
        return numberOf(this.#text('real'), /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu);
      }
      default: {
        throw new NotAPlistError();
      }
    }
  }

  #array(): PlistValue[] {
    const items: PlistValue[] = [];
    while (this.#peek()?.kind !== 'close') {
      items.push(this.value());
    }
    this.close('array');
    return items;
  }

  #dict(): Map<string, PlistValue> {
    const entries = new Map<string, PlistValue>();
    while (this.#peek()?.kind !== 'close') {
      const token = this.#next();
      let key = '';
      if (token.kind === 'open' && token.name === 'key') {
        key = this.#text('key');
      } else if (token.kind !== 'empty' || token.name !== 'key') {
        throw new NotAPlistError();
      }
      if (entries.has(key)) {
        throw new NotAPlistError();
      }
      entries.set(key, this.value());
    }
    this.close('dict');
    return entries;
  }
}

function emptyValue(name: string): PlistValue {
  switch (name) {
    case 'array': {
      return [];
    }
    case 'dict': {
      return new Map();
    }
    case 'false': {
      return false;
    }
    case 'true': {
      return true;
    }
    case 'date':
    case 'data':
    case 'string': {
      return '';
    }
    default: {
      throw new NotAPlistError();
    }
  }
}

function numberOf(text: string, form: RegExp): number {
  if (!form.test(text.trim())) {
    throw new NotAPlistError();
  }
  return Number(text.trim());
}
