import { afterEach, expect, test } from 'bun:test';
import { STOP, betweenPairs, pairOrder } from '../src/experiment.ts';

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
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'echo lock lost >&2; exit 4';
  const error: unknown = await betweenPairs(() => undefined).catch((e: unknown) => e);
  expect(String(error)).toContain('DOUBLETAKE_BETWEEN_PAIRS exited 4: lock lost');
});

test('ordinary pairs and pairs after a pause each alternate, whatever the cadence', () => {
  const plain = pairOrder();
  expect([false, false, false, false].map(plain)).toEqual([true, false, true, false]);
  for (const cadence of [
    [false, true, false, true, false, true, false, true],
    [
      false,
      true,
      false,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ],
  ]) {
    const order = pairOrder();
    const firsts = cadence.map(order);
    for (const kind of [true, false]) {
      const mine = firsts.filter((_, i) => cadence[i] === kind);
      expect(Math.abs(mine.filter(Boolean).length - mine.filter((x) => !x).length)).toBeLessThanOrEqual(1);
    }
  }
});

test('a hook that outlives the deadline is killed with its children', async () => {
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'sleep 30 & sleep 30; wait';
  const t = Date.now();
  const error: unknown = await betweenPairs(() => undefined, 300).catch((e: unknown) => e);
  expect(String(error)).toContain('still blocked');
  expect(Date.now() - t).toBeLessThan(5000);
});

test('exit 3 asks the bench to stop', async () => {
  process.env.DOUBLETAKE_BETWEEN_PAIRS = 'echo stopping; exit 3';
  expect(await betweenPairs(() => undefined)).toBe(STOP);
});
