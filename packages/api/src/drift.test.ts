import { describe, expect, test } from 'vite-plus/test';

import { driftSnapshotSchema, maxDriftThings, nodeDriftSchema } from './drift.js';

const checkedAt = '2026-12-01T01:00:00.000Z';

const retired = (thing: string) => ({
  formula: 'brew.formula',
  formulaVersion: 3,
  since: checkedAt,
  thing,
});

// Whether a snapshot with nothing drifted and `value` as its retired things reads.
const parse = (value: unknown) =>
  driftSnapshotSchema.safeParse({ checkedAt, omitted: 0, retired: value, things: [] }).success;

describe('the things whose formula was retired', () => {
  test('a snapshot reads with them and without them, as an earlier Agent sends it', () => {
    const without = { checkedAt, omitted: 0, things: [] };
    expect(driftSnapshotSchema.parse(without)).toEqual(without);
    const withRetired = {
      ...without,
      retired: { omitted: 0, things: [retired('brew.formula:jq')] },
    };
    expect(driftSnapshotSchema.parse(withRetired)).toEqual(withRetired);
  });

  test('they name each thing once, keep to the bound, and refuse a field they do not know', () => {
    expect(parse({ omitted: 0, things: [retired('a:1'), retired('a:1')] })).toBe(false);
    expect(
      parse({
        omitted: 1,
        things: Array.from({ length: maxDriftThings + 1 }, (_, n) => retired(`a:${n}`)),
      }),
    ).toBe(false);
    expect(parse({ omitted: 0, things: [{ ...retired('a:1'), extra: 1 }] })).toBe(false);
    expect(parse({ omitted: -1, things: [] })).toBe(false);
  });

  test('the state answer carries them with when the Hub first heard of each', () => {
    const answer = {
      checkedAt,
      heardAt: checkedAt,
      omitted: 0,
      retired: { omitted: 2, things: [{ ...retired('brew.formula:jq'), heardAt: checkedAt }] },
      things: [],
    };
    expect(nodeDriftSchema.parse(answer)).toEqual(answer);
  });
});
