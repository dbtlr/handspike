import { shellQuote } from '../ssh/quote.js';

export const nextForNode = (node: string, checkout: string, database: string) =>
  `handspike-hub node apply ${node} --fleet ${shellQuote(checkout)} --database ${shellQuote(database)} --sudo-stdin --yes`;
