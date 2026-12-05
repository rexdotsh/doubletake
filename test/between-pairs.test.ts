import { afterEach, expect, test } from 'bun:test';
import { betweenPairs, pairOrder } from '../src/experiment.ts';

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
  const error: unknown = await betweenPairs(() => undefined).catch((e: unknown) => e);
  expect(String(error)).toContain('DOUBLETAKE_BETWEEN_PAIRS exited 3: lock lost');
});

test('pairs alternate; after pauses the first side is balanced', () => {
  const plain = pairOrder();
  expect([false, false, false, false].map(plain)).toEqual([true, false, true, false]);
  // Pauses that always land where a head-first pair was due: they still split between the sides.
  const order = pairOrder();
  const firsts = [false, true, false, true, false, true, false, true].map(order);
  const afterPause = firsts.filter((_, i) => i % 2 === 1);
  expect(afterPause.filter(Boolean).length).toBe(2);
  expect(afterPause.filter((x) => !x).length).toBe(2);
  expect(Math.abs(firsts.filter(Boolean).length - firsts.filter((x) => !x).length)).toBeLessThanOrEqual(2);
});

test('a hook that outlives the deadline is killed with its children', async () => {
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'sleep 30 & sleep 30; wait';
  const t = Date.now();
  const error: unknown = await betweenPairs(() => undefined, 300).catch((e: unknown) => e);
  expect(String(error)).toContain('still blocked');
  expect(Date.now() - t).toBeLessThan(5000);
});
