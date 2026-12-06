import { afterEach, expect, test } from 'bun:test';
import { cpus } from 'node:os';
import { baselineLimit, tooBusy } from '../src/experiment.ts';
import { type CpuSnapshot, loadOf, setSteady, steadyBetween, summarize } from '../src/host.ts';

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

const snap = (at: number, procs: [number, string, number][]): CpuSnapshot => ({
  at,
  procs: new Map(procs.map(([pid, name, cpu]) => [pid, { start: 100_000, cpu, name }])),
});

test('only steady programs running at the baseline get credit, each up to its own baseline', () => {
  const a = snap(0, [
    [7, 'qemu-system-aarch64', 0],
    [8, 'dasd', 0],
    [9, 'node', 0],
  ]);
  const b = snap(10_000, [
    [7, 'qemu-system-aarch64', 30_000],
    [8, 'dasd', 10_000],
    [9, 'node', 20_000],
  ]);
  const base = steadyBetween(a, b);
  expect([...base.values()].map((x) => x.cores)).toEqual([3, 1]); // the emulator and the service; never node
  setSteady(base);
  // A second later the emulator uses 3.6 cores, dasd 0.5, node 2, and a new node 5: 0.6 + 2 + 5 count.
  const c = snap(11_000, [
    [7, 'qemu-system-aarch64', 33_600],
    [8, 'dasd', 10_500],
    [9, 'node', 22_000],
    [10, 'node', 5000],
  ]);
  const load = loadOf(b, c);
  expect(load.cores).toBeCloseTo(11.1);
  expect(load.excess).toBeCloseTo(7.6);
  const others = summarize(Array.from({ length: 5 }, () => load));
  expect(others.busiestExcess).toBeCloseTo(7.6);
  expect(others.excessTop?.[0]?.name).toBe('node');
});

test('with a baseline: load above it or the hard cap refuse; without one, the plain limit', () => {
  process.env.DOUBLETAKE_BUSY_LIMIT = '1';
  process.env.DOUBLETAKE_BUSY_BASELINE = '7';
  expect(baselineLimit()).toBe(7);
  const half = cpus().length / 2;
  const base = { mean: half, busiest: half, top: [], busiestTop: [] };
  expect(tooBusy(base)).toContain('limit 1'); // no baseline measured: the plain limit
  expect(tooBusy({ ...base, busiestAll: half, busiestExcess: 4 })).toBeUndefined();
  expect(tooBusy({ ...base, busiestAll: half, busiestExcess: 8 })).toContain('above the steady load');
  expect(tooBusy({ ...base, busiestAll: cpus().length, busiestExcess: 0 })).toContain('cap');
});
