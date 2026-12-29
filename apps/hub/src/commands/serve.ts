import { once } from 'node:events';
import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';

import type { RunOpenssl } from '@handspike/service/hub-identity.js';
import { Command } from '@loomcli/core';
import type { Host } from '@loomcli/core';

import { startHub } from '../hub.js';

// The exit codes of a shell for a program it could not run and for one it did not find.
const notStarted = new Set([126, 127]);

function canRun(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The openssl on the PATH as seen from where the Hub was started, because openssl can run in another
// folder and a PATH can name a relative one. When there is none, the shell says so.
function findOpenssl({ cwd, env }: Pick<Host, 'cwd' | 'env'>): string {
  const files = env.PATH?.split(':').map((folder) =>
    folder.startsWith('/') ? `${folder}/openssl` : `${cwd}/${folder}/openssl`,
  );
  return files?.find(canRun) ?? 'openssl';
}

// Runs the openssl on the Hub's PATH, which opens /dev/stdin by path to read a private key. On Linux
// `host.spawn` gives a child a socket as standard input, and Linux refuses to open one by path. The
// shell gives openssl a pipe instead, and the key stays out of every argument and file. This works
// around Loom: start openssl directly once Loom's LM-s193 is released.
function opensslOf(host: Pick<Host, 'cwd' | 'env' | 'spawn'>): RunOpenssl {
  return async (args, input, cwd = host.cwd) => {
    const script = '/bin/cat | "$0" "$@"';
    const command = ['-c', script, findOpenssl(host), ...args];
    const result = await host.spawn('/bin/sh', command, { cwd, input }).exited;
    return result.kind === 'exited' && !notStarted.has(result.code)
      ? { code: result.code, stderr: result.stderr.text, stdout: result.stdout.text }
      : { code: undefined, stderr: '', stdout: '' };
  };
}

export const serveCommand = new Command('serve', {
  description: 'Start the Hub in the foreground.',
})
  .option('state', { description: 'Private Hub directory.', required: true, type: 'string' })
  .option('fleet', { description: 'Trusted inventory workspace.', type: 'string' })
  .option('listen', {
    default: '127.0.0.1:7420',
    description: 'Concrete host:port used by the Hub and its Nodes.',
    type: 'string',
  })
  .action(async ({ options, host, signal, out }) => {
    const server = await startHub(
      resolve(host.cwd, options.state),
      options.listen,
      opensslOf(host),
      (message) => {
        void out.warn(message);
      },
      options.fleet ? { fleet: resolve(host.cwd, options.fleet), host } : undefined,
    );
    try {
      await out.info(`Hub listening at ${server.origin}`);
      if (!signal.aborted) {
        await once(signal, 'abort');
      }
    } finally {
      await server.stop();
    }
  });
