import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairOrder, readSeriesStates } from '../src/experiment.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

test('series.json: valid states are read back, anything else is dropped', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'dt-resume-'));
  dirs.push(dir);
  expect(await readSeriesStates(dir)).toEqual({});
  const state = { pairs: [], lengths: [60_000], next: { resumed: false, ordinary: true }, resumes: 1 };
  await writeFile(join(dir, 'series.json'), JSON.stringify({ cold: state, junk: { pairs: 3 } }));
  expect(await readSeriesStates(dir)).toEqual({ cold: state });
});

test('a resumed series continues each alternation where it stopped', () => {
  const next = { resumed: true, ordinary: true };
  const first = pairOrder(next);
  expect([false, false, true].map(first)).toEqual([true, false, true]);
  const resumed = pairOrder({ ...next });
  expect([true, false].map(resumed)).toEqual([false, true]);
});
