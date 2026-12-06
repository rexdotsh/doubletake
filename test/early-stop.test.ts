import { expect, test } from 'bun:test';
import { earlyLook } from '../src/experiment.ts';

const looks = (pairs: number | 'auto', max: number) =>
  Array.from({ length: max }, (_, i) => i + 1).filter((n) => earlyLook(n, pairs));

test('extra looks: from 6 pairs to the first planned look, and planned looks under a fixed count', () => {
  expect(looks('auto', 40)).toEqual([6, 7]);
  expect(looks(8, 8)).toEqual([6, 7]);
  expect(looks(20, 20)).toEqual([6, 7, 8, 12, 18]);
  expect(looks(6, 6)).toEqual([]);
});
