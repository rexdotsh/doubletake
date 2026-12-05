import { afterEach, expect, test } from 'bun:test';
import { cpus } from 'node:os';
import { limit } from '../src/experiment.ts';

const before = process.env.DOUBLETAKE_BUSY_LIMIT;
afterEach(() => {
  if (before === undefined) delete process.env.DOUBLETAKE_BUSY_LIMIT;
  else process.env.DOUBLETAKE_BUSY_LIMIT = before;
});

test('the busy limit is half the cores unless DOUBLETAKE_BUSY_LIMIT sets it', () => {
  delete process.env.DOUBLETAKE_BUSY_LIMIT;
  expect(limit()).toBe(cpus().length / 2);
  process.env.DOUBLETAKE_BUSY_LIMIT = '1.5';
  expect(limit()).toBe(1.5);
  process.env.DOUBLETAKE_BUSY_LIMIT = 'nonsense';
  expect(limit()).toBe(cpus().length / 2);
  process.env.DOUBLETAKE_BUSY_LIMIT = '9999';
  expect(limit()).toBe(cpus().length);
});
