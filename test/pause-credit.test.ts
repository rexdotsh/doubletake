import { afterEach, expect, test } from 'bun:test';
import { credit } from '../src/experiment.ts';

const before = process.env.DOUBLETAKE_PAUSE_CREDIT;
afterEach(() => {
  if (before === undefined) delete process.env.DOUBLETAKE_PAUSE_CREDIT;
  else process.env.DOUBLETAKE_PAUSE_CREDIT = before;
});

test('pauses move the deadline out, up to the credit', () => {
  process.env.DOUBLETAKE_PAUSE_CREDIT = '5m';
  const o: { deadline?: number; credited?: number } = { deadline: 1_000_000 };
  credit(o, 120_000);
  expect(o.deadline).toBe(1_120_000);
  credit(o, 600_000); // only 3 min of credit left
  expect(o.deadline).toBe(1_300_000);
  credit(o, 60_000);
  expect(o.deadline).toBe(1_300_000);
  delete process.env.DOUBLETAKE_PAUSE_CREDIT;
  const plain: { deadline?: number; credited?: number } = { deadline: 5 };
  credit(plain, 60_000);
  expect(plain.deadline).toBe(5);
});
