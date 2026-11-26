import { expect, test } from 'vite-plus/test';

import { selectKinds } from './machines.ts';

test('selectKinds keeps the rig order, drops repeats, and means both when empty', () => {
  expect(selectKinds(['macos', 'linux', 'macos'])).toEqual(['linux', 'macos']);
  expect(selectKinds([])).toEqual(['linux', 'macos']);
  expect(selectKinds(undefined)).toEqual(['linux', 'macos']);
});
