import { afterEach, expect, test } from 'bun:test';
import { betweenPairs } from '../src/experiment.ts';

const before = process.env.DOUBLETAKE_BETWEEN_PAIRS;
afterEach(() => {
  if (before === undefined) delete process.env.DOUBLETAKE_BETWEEN_PAIRS;
  else process.env.DOUBLETAKE_BETWEEN_PAIRS = before;
});

test('no command: no pause', async () => {
  delete process.env.DOUBLETAKE_BETWEEN_PAIRS;
  expect(await betweenPairs(() => undefined)).toBe(0);
});

test('the command runs, its output is logged, and its time is returned', async () => {
  const lines: string[] = [];
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'sleep 0.2; echo yielded to 1 build';
  expect(await betweenPairs((l) => lines.push(l))).toBeGreaterThanOrEqual(150);
  expect(lines).toEqual(['yielded to 1 build']);
});

test('a failing command ends the bench', async () => {
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'echo lock lost >&2; exit 3';
  expect(betweenPairs(() => undefined)).rejects.toThrow('DOUBLETAKE_BETWEEN_PAIRS exited 3: lock lost');
});
