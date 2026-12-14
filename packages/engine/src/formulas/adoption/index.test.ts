import { expect, test } from 'vite-plus/test';

import { builtInFormulas } from '../index.js';
import { adoptionFormulas } from './index.js';

test('the adoption formulas are the Hub’s, at their versions, and none is the Agent’s own', () => {
  expect([...adoptionFormulas].map(([name, f]) => [name, f.version, f.privilege])).toEqual([
    ['access.account', 1, 'ssh-access'],
    ['access.authorized-keys', 1, 'ssh-access'],
    ['access.authorized-key', 1, 'ssh-access'],
    ['access.sudo', 1, 'ssh-access'],
    ['access.login', 1, 'ssh-access'],
    ['access.no-passwordless-sudo', 1, 'sudo'],
    ['agent.lingering', 1, 'sudo'],
    ['agent.stopped', 1, 'sudo'],
    ['agent.pairing', 2, 'user'],
    ['agent.service', 1, 'sudo'],
    ['agent.expected-attempt', 1, 'user'],
  ]);
  for (const name of adoptionFormulas.keys()) {
    expect(builtInFormulas.has(name)).toBe(false);
  }
});
