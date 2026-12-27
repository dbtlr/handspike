import { once } from 'node:events';
import { resolve } from 'node:path';

import { Command } from '@loomcli/core';

import { startHub } from '../hub.js';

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
      async (args, input) => {
        const result = await host.spawn('openssl', args, { input }).exited;
        return result.kind === 'exited'
          ? { code: result.code, stderr: result.stderr.text, stdout: result.stdout.text }
          : { code: undefined, stderr: '', stdout: '' };
      },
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
