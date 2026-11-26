import { expect, test } from 'vite-plus/test';

import { parseVmList, TartError } from './tart.ts';

test('parseVmList reads the name and running flag of each VM', () => {
  const json = JSON.stringify([
    { Disk: 50, Name: 'a', Running: true, State: 'running' },
    { Name: 'b', Running: false },
  ]);
  expect(parseVmList(json)).toEqual([
    { name: 'a', running: true },
    { name: 'b', running: false },
  ]);
});

test('parseVmList rejects an entry without a Running flag', () => {
  expect(() => parseVmList('[{"Name":"a"}]')).toThrow(TartError);
});
