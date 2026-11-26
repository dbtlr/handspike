import { Command, FatalError } from '@loomcli/core';

// A placeholder until the Hub service is built: it names the command the service will run under.
export const serveCommand = new Command('serve', {
  description: 'Run the Hub service.',
}).action(() => {
  throw new FatalError('The Hub service is not built yet.');
});
