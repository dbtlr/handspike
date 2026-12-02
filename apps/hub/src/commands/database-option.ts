import { optionSet } from '@loomcli/core';

/** `--database`, the Hub's database file, which every command that opens the database takes. */
export const databaseOption = optionSet({
  database: {
    description:
      'The database file. Defaults to handspike-hub/hub.db under $XDG_STATE_HOME, or under $HOME/.local/state.',
    env: 'HANDSPIKE_HUB_DATABASE',
    type: 'string',
  },
});
