import { afterEach, expect, test } from 'bun:test';
import { cpus } from 'node:os';
import { baselineLimit, tooBusy } from '../src/experiment.ts';
import { excessCores, setSteady } from '../src/host.ts';

const saved = { base: process.env.DOUBLETAKE_BUSY_BASELINE, limit: process.env.DOUBLETAKE_BUSY_LIMIT };
afterEach(() => {
  setSteady(undefined);
  for (const [k, v] of [
    ['DOUBLETAKE_BUSY_BASELINE', saved.base],
    ['DOUBLETAKE_BUSY_LIMIT', saved.limit],
  ] as const)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

test('steady programs count only above their baseline; new programs count whole', () => {
  setSteady(
    new Map([
      ['qemu', 3],
      ['dasd', 1],
    ]),
  );
  // 1 s: qemu used 3.6 cores, dasd 0.5, node 2: only qemu's 0.6 above its baseline and node count.
  const programs = new Map([
    ['qemu', 3600],
    ['dasd', 500],
    ['node', 2000],
  ]);
  expect(excessCores(6.1, programs, 1000)).toBeCloseTo(2.6);
  setSteady(undefined);
  expect(excessCores(6.1, programs, 1000)).toBe(6.1);
});

test('with a baseline, a narrow total passes and a big new load or the hard cap refuses', () => {
  process.env.DOUBLETAKE_BUSY_LIMIT = '1';
  process.env.DOUBLETAKE_BUSY_BASELINE = '7';
  expect(baselineLimit()).toBe(7);
  expect(tooBusy(1.5, 0)).toBeDefined(); // no baseline measured yet: the plain limit
  setSteady(new Map([['qemu', 4]]));
  const half = cpus().length / 2;
  expect(tooBusy(half, 4.1)).toBeUndefined();
  expect(tooBusy(half, 11)).toContain('above the steady load');
  expect(tooBusy(cpus().length, 0)).toContain('cap');
  delete process.env.DOUBLETAKE_BUSY_BASELINE;
  expect(tooBusy(1.5, 0)).toContain('limit 1');
});
