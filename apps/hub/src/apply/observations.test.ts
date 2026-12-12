import { expect, test } from 'vite-plus/test';

import { observationsFromState, sourceOutcomes } from './observations.js';

const captured = (provider: string) => ({
  data: { value: provider },
  provider,
  status: 'captured',
  summary: `${provider} captured`,
});

test('a valid state converts to the planner’s observations', () => {
  const result = observationsFromState(
    {
      apps: { provider: 'apps', status: 'skipped', summary: 'not macOS' },
      brew: captured('brew'),
      git: { provider: 'git', status: 'failed', summary: 'git failed' },
      mise: { provider: 'mise', status: 'absent', summary: 'no mise' },
    },
    ['brew', 'mise', 'apps', 'git'],
  );
  expect(result.kind).toBe('observations');
  if (result.kind === 'observations') {
    expect([...result.observations.keys()].toSorted()).toEqual(['apps', 'brew', 'git', 'mise']);
    expect(result.observations.get('brew')).toEqual(captured('brew'));
    expect(result.observations.get('mise')?.status).toBe('absent');
  }
});

test('a key that is not the provider it holds is unreadable', () => {
  const result = observationsFromState({ brew: captured('mise') }, []);
  expect(result.kind).toBe('unreadable');
});

test('a key that is not a capture source id is unreadable', () => {
  const result = observationsFromState({ Brew: captured('Brew') }, []);
  expect(result.kind).toBe('unreadable');
});

test('captured without data is unreadable', () => {
  const result = observationsFromState(
    { brew: { provider: 'brew', status: 'captured', summary: 's' } },
    [],
  );
  expect(result.kind).toBe('unreadable');
});

test.each([null, 'text', 3, ['a']])(
  'captured with data %j, not an object, is unreadable',
  (data) => {
    const result = observationsFromState(
      { brew: { data, provider: 'brew', status: 'captured', summary: 's' } },
      [],
    );
    expect(result).toEqual({
      detail: 'brew is captured with data that is not an object',
      kind: 'unreadable',
    });
  },
);

test('data on a status that is not captured is unreadable', () => {
  const result = observationsFromState(
    { brew: { data: 1, provider: 'brew', status: 'absent', summary: 's' } },
    [],
  );
  expect(result.kind).toBe('unreadable');
});

test('a status that is not one of the four is unreadable', () => {
  const result = observationsFromState(
    { brew: { provider: 'brew', status: 'weird', summary: 's' } },
    [],
  );
  expect(result.kind).toBe('unreadable');
});

test('a value that is not an object, or a summary that is not text, is unreadable', () => {
  expect(observationsFromState({ brew: 'x' }, []).kind).toBe('unreadable');
  expect(
    observationsFromState({ brew: { provider: 'brew', status: 'absent', summary: 3 } }, []).kind,
  ).toBe('unreadable');
});

test('a provider the state lacks makes it incomplete, naming it', () => {
  expect(observationsFromState({ brew: captured('brew') }, ['brew', 'mise'])).toEqual({
    kind: 'incomplete',
    missing: ['mise'],
  });
});

test('an empty state, as a new log leaves it, is incomplete for every engine provider', () => {
  const result = observationsFromState({});
  expect(result.kind).toBe('incomplete');
  expect(result.kind === 'incomplete' && result.missing).toContain('files');
});

test("each provider's latest capture reads as ok, failed, missing, or unreadable, in the order given", () => {
  expect(
    sourceOutcomes(
      {
        apps: { provider: 'apps', status: 'skipped', summary: 'not macOS' },
        brew: captured('brew'),
        git: { provider: 'git', status: 'failed', summary: 'git failed' },
        mise: { provider: 'other', status: 'absent', summary: 'no mise' },
      },
      ['brew', 'git', 'apps', 'mise', 'shell'],
    ),
  ).toEqual([
    { outcome: 'ok', provider: 'brew' },
    { outcome: 'failed', provider: 'git' },
    { outcome: 'ok', provider: 'apps' },
    { outcome: 'unreadable', provider: 'mise' },
    { outcome: 'missing', provider: 'shell' },
  ]);
});
