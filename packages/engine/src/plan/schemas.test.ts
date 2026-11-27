import { expect, test } from 'vite-plus/test';

import { InvalidFleetFileError } from '../fleet/repo.js';
import { document, workspacesSchema } from './schemas.js';

const root = (value: unknown) =>
  document({ workspaces: { root: value } }, 'workspaces', workspacesSchema).root;

test.each(['workspaces', './workspaces', '~/a/../workspaces', '/srv/../workspaces', '~user/ws'])(
  'a workspace root of %j fails when the configuration is read, naming the document',
  (value) => {
    expect(() => root(value)).toThrow(InvalidFleetFileError);
    expect(() => root(value)).toThrow(/^layers\/\*\/workspaces\.yaml is invalid: root: EINVAL: /);
  },
);

test('the default workspace root, ~/workspaces, passes', () => {
  expect(document({}, 'workspaces', workspacesSchema).root).toBe('~/workspaces');
});

test('a workspace root is kept as the path rule gives it', () => {
  expect(root('~/code//work/')).toBe('~/code/work');
  expect(root('/srv/./ws/')).toBe('/srv/ws');
});
