import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CpuSnapshot, coresBetween, snapshot } from '../src/host.ts';

const saved = { path: process.env.PATH, bg: process.env.DOUBLETAKE_IGNORE_BACKGROUND, platform: process.platform };
let dir = '';
afterEach(() => {
  process.env.PATH = saved.path;
  if (saved.bg === undefined) delete process.env.DOUBLETAKE_IGNORE_BACKGROUND;
  else process.env.DOUBLETAKE_IGNORE_BACKGROUND = saved.bg;
  Object.defineProperty(process, 'platform', { value: saved.platform });
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('background-QoS processes are flagged from the same ps row on macOS only', async () => {
  dir = mkdtempSync(join(tmpdir(), 'dt-ps-'));
  writeFileSync(
    join(dir, 'ps'),
    `#!/bin/sh
case "$2" in
  pid=,ppid=,etime=,time=,pri=,command=) printf '  101     1 01:00 0:30.00   4 /usr/bin/java gradle\\n  202     1 01:00 0:10.00  31 /Apps/Sim app\\n' ;;
  pid=,ppid=,etime=,time=,command=) printf '  101     1 01:00 0:30.00 /usr/bin/java gradle\\n  202     1 01:00 0:10.00 /Apps/Sim app\\n' ;;
  pid=,comm=) printf '  101 /usr/bin/java\\n  202 /Apps/Sim\\n' ;;
esac
`,
  );
  chmodSync(join(dir, 'ps'), 0o755);
  process.env.PATH = `${dir}:${saved.path}`;
  process.env.DOUBLETAKE_IGNORE_BACKGROUND = '1';
  Object.defineProperty(process, 'platform', { value: 'linux' });
  expect((await snapshot(() => false)).procs.get(101)?.background).toBeUndefined();
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const s = await snapshot(() => false);
  expect(s.procs.get(101)).toMatchObject({ background: true, cpu: 30_000, name: 'java' });
  expect(s.procs.get(202)?.background).toBeUndefined();
});

const snap = (at: number, cpu: number, background: boolean): CpuSnapshot => ({
  at,
  procs: new Map([[7, { start: 0, cpu, name: 'java', ...(background && { background: true }) }]]),
});

test('a background process adds no cores; one promoted out of it counts only its delta', () => {
  expect(coresBetween(snap(1000, 30_000, true), snap(2000, 30_900, true))).toBe(0);
  expect(coresBetween(snap(1000, 30_000, true), snap(2000, 30_500, false))).toBe(0.5);
  expect(coresBetween(snap(1000, 30_000, false), snap(2000, 30_500, true))).toBe(0.5); // demoted mid-interval: counted
});
