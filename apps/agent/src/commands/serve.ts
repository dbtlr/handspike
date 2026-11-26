import { Command, FatalError } from '@loomcli/core';

// A placeholder until the Agent service is built: it names the command the service will run under.
export const serveCommand = new Command('serve', {
  description: 'Run the Agent service on this Node.',
}).action(() => {
  throw new FatalError('The Agent service is not built yet.');
});
