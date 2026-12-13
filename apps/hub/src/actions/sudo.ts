import { shellQuote } from '../ssh/quote.js';

export const nextForNode = (node: string, checkout: string) =>
  `handspike-hub node apply ${node} --fleet ${shellQuote(checkout)} --sudo-stdin --yes`;
