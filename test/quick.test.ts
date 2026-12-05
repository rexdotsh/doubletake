import { expect, test } from 'bun:test';
import { type Bench, selectCases } from '../src/bench.ts';

const bench: Bench = { app: { ios: 'x' }, cases: { first: { primary: 'launch' }, second: { primary: 'launch' } } };

test('--quick runs only the first case unless cases are named', () => {
  expect(selectCases(bench, undefined, true)).toEqual(['first']);
  expect(selectCases(bench, ['second'], true)).toEqual(['second']);
  expect(selectCases(bench, undefined)).toEqual(['first', 'second']);
});
