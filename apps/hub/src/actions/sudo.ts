import { shellQuote } from '../ssh/quote.js';

/** The command that applies the plan for `node` of the Hub's database at `database` with sudo. */
export const nextForNode = (node: string, database: string) =>
  `handspike-hub node apply ${node} --database ${shellQuote(database)} --sudo-stdin --yes`;
