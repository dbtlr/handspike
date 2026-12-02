import { constants } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Host } from '@loomcli/core';

import { SshConnectionError } from './errors.js';
import { askpassProgram, passwordPipe } from './options.js';
import { shellQuote } from './quote.js';

// The bootstrap password reaches `ssh` from the Hub's memory (ADR-0045). The connection's folder
// holds an askpass program and a named pipe. The program reads one line from the pipe; the Hub
// writes the password into the pipe each time a reader opens it, so the password is never in a
// file at rest, an argument, or an environment variable, and the folder holds no secret.

/** The askpass program: prints the one line it reads from the pipe. */
export function askpassScript(pipe: string): string {
  return `#!/bin/sh\nIFS= read -r line < ${shellQuote(pipe)} && printf '%s\\n' "$line"\n`;
}

/** The password served through the pipe until `stop`. */
export type PasswordServer = {
  /** The askpass program's path, for `SSH_ASKPASS`. */
  askpass: string;
  /** Stops serving, and removes the program and the pipe. */
  stop: () => Promise<void>;
};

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
      // Waits until a reader opens the pipe: the askpass program, or `stop`.
      // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
      const writer = await open(pipe, 'w');
      try {
        if (!state.stopped) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
          await writer.write(`${password}\n`);
        }
      } finally {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one reader at a time, each in turn.
        await writer.close();
      }
    }
  }
  const serving = serve();

  return {
    askpass,
    stop: async () => {
      state.stopped = true;
      // Opening the pipe to read lets a writer waiting to open it go on, see `stopped`, and end.
      const reader = await open(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        await serving;
      } finally {
        await reader.close();
      }
      await rm(pipe, { force: true });
      await rm(askpass, { force: true });
    },
  };
}
