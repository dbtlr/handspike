import { readFile } from 'node:fs/promises';

import { EX_DATAERR, FatalError } from '@loomcli/core';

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
 * the parser's message quotes the text, which holds the bootstrap password.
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
