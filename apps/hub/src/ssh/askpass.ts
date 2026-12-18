import { constants } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import type { Host } from '@loomcli/core';

import { SshConnectionError } from './errors.js';
import { askpassProgram, passwordPipe } from './options.js';
import { shellQuote } from './quote.js';

// The bootstrap password reaches `ssh` from the Hub's memory (ADR-0045). The connection's folder
// holds an askpass program and a named pipe. The program reads one line from the pipe; the Hub
// looks for a reader at the pipe without waiting on it, and writes the password each time it finds
// one, so the password is never in a file at rest, an argument, or an environment variable, and the
// folder holds no secret.

/**
 * The askpass program: prints the one line it reads from the pipe. A program can open the pipe
 * while the Hub's writer for the program before it is still open, and read the end of the file
 * when that writer closes; it then opens the pipe again and waits for the Hub's next look. Once the
 * pipe is gone it ends without a line.
 */
export function askpassScript(pipe: string): string {
  const at = shellQuote(pipe);
  return [
    '#!/bin/sh',
    `while [ -p ${at} ]; do`,
    `  if IFS= read -r line < ${at}; then printf '%s\\n' "$line"; exit 0; fi`,
    'done',
    'exit 1',
    '',
  ].join('\n');
}

/** The password served through the pipe until `stop`. */
export type PasswordServer = {
  /** The askpass program's path, for `SSH_ASKPASS`. */
  askpass: string;
  /** Stops serving, and removes the program and the pipe. */
  stop: () => Promise<void>;
};

/** How often the Hub looks for a reader at the pipe. */
const pollMs = 10;

/**
 * The pipe opened to write, or undefined while no reader has it open. The open never waits, so it
 * never holds one of the threads that every file call of the Hub shares.
 */
async function openForReader(pipe: string): Promise<FileHandle | undefined> {
  try {
    return await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENXIO') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Removes the pipe, letting each askpass program at it end without the password. The pipe is held
 * open to write, writing nothing, while it is removed: a program waiting to open it, or opening it
 * until it is gone, opens it then, and reads the end of the file once it is closed. A program that
 * comes later finds no pipe. Opening the pipe to read and write never waits for a reader.
 */
async function releaseReaders(pipe: string): Promise<void> {
  const holder = await open(pipe, constants.O_RDWR | constants.O_NONBLOCK).catch(() => undefined);
  try {
    await rm(pipe, { force: true });
  } finally {
    await holder?.close();
  }
}

/** Makes the askpass program and the pipe in the folder, and serves the password through them. */
export async function servePassword(
  host: Pick<Host, 'spawn'>,
  folder: string,
  password: string,
): Promise<PasswordServer> {
  const pipe = join(folder, passwordPipe);
  const askpass = join(folder, askpassProgram);
  const made = await host.spawn('mkfifo', ['-m', '600', pipe], { cwd: folder, stdout: 'ignore' })
    .exited;
  if (made.kind !== 'exited' || made.code !== 0) {
    throw new SshConnectionError(`The Hub could not make the askpass pipe in ${folder}.`);
  }
  await writeFile(askpass, askpassScript(pipe), { flag: 'wx', mode: 0o700 });

  const state = { stopped: false };
  async function serve(): Promise<void> {
    try {
      await serveEach();
    } catch {
      // The pipe is gone or cannot be opened: the askpass program reads nothing, and the login
      // fails as a refused password would.
    }
  }
  async function serveEach(): Promise<void> {
    while (!state.stopped) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
      const writer = await openForReader(pipe);
      if (writer !== undefined && state.stopped) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the last look, after the stop.
        await writer.close();
      } else if (writer !== undefined) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
          await writer.write(`${password}\n`);
        } catch {
          // The reader left before the line reached it.
        } finally {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
          await writer.close();
        }
      }
      // Gives the reader time to read its line and leave before the pipe is offered again.
      // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
      await Bun.sleep(pollMs);
    }
  }
  const serving = serve();

  return {
    askpass,
    stop: async () => {
      state.stopped = true;
      await serving;
      await releaseReaders(pipe);
      await rm(askpass, { force: true });
    },
  };
}
