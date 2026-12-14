import { readFile } from 'node:fs/promises';

import { EX_DATAERR, EX_USAGE, FatalError } from '@loomcli/core';
import type { Content } from '@loomcli/core';

import { bootstrapPasswordFrom } from './declaration.js';
import type { DeclarationRead } from './declaration.js';

/** The declaration file could not be read, or does not declare a machine. */
export class DeclarationError extends FatalError {
  static override readonly code = 'bad-declaration';
  static override readonly exitCode = EX_DATAERR;

  constructor(file: string, issues: readonly string[]) {
    super(`The declaration ${file} does not declare a machine:\n- ${issues.join('\n- ')}`);
    this.name = 'DeclarationError';
  }
}

/**
 * Reads the declaration file. A file that is not valid JSON is refused saying only that, since
 * the parser's message quotes the text, which may hold a secret.
 */
export async function readDeclarationFile<T>(
  file: string,
  parse: (value: unknown) => DeclarationRead<T>,
): Promise<T> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new DeclarationError(file, [error instanceof Error ? error.message : String(error)]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DeclarationError(file, ['the file is not valid JSON']);
  }
  const read = parse(value);
  if (!read.ok) {
    throw new DeclarationError(file, read.issues);
  }
  return read.declaration;
}

/** The bootstrap password on standard input cannot be read. The message never quotes it. */
export class BootstrapPasswordError extends FatalError {
  static override readonly code = 'bootstrap-password';
  static override readonly exitCode = EX_USAGE;

  constructor(issue: string) {
    super(
      `The bootstrap password could not be read: ${issue}. Pipe it to the command, as one line.`,
    );
    this.name = 'BootstrapPasswordError';
  }
}

// One line of at most 255 bytes, its line ending, and one byte more to tell a longer input apart.
const passwordInputLimit = 258;

/**
 * Reads the bootstrap password from the command's standard input (ADR-0053), as the one line it
 * holds, so the password is never in a file. It reads no more than a password can be, decodes it as
 * UTF-8 strictly, and throws `BootstrapPasswordError` for anything else, never quoting the input.
 */
export async function readBootstrapPassword(stdin: Pick<Content, 'stream'>): Promise<string> {
  let text: string | undefined;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stdin.stream()) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      chunks.push(bytes);
      if (size >= passwordInputLimit) {
        break;
      }
    }
    if (size < passwordInputLimit) {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks),
      );
    }
  } catch {
    // Neither a stream's diagnostics nor a rejected value goes into the failure.
  }
  // An input too long or not UTF-8 reads as none, which is refused as not one line.
  const read = bootstrapPasswordFrom(text ?? '');
  if (!read.ok) {
    throw new BootstrapPasswordError(read.issue);
  }
  return read.password;
}
