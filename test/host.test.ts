import { expect, test } from 'bun:test';
import {
  addByProgram,
  busiest,
  coresBetween,
  others,
  parsePs,
  programOf,
  summarize,
  watchOthers,
} from '../src/host.ts';

const ps = `  1     0 2-01:00:00   1:00.00 /sbin/launchd
 100     1      05:00   0:10.00 node doubletake.mjs bench
 101   100      00:02   0:01.00 xcrun simctl launch ABCD app
 200     1   01:00:00   0:30.00 /CoreSimulator/Devices/ABCD/launchd_sim
 201   200      10:00   0:05.00 /CoreSimulator/Devices/ABCD/data/App.app/App
 300     1      02:00   2:00.00 xcodebuild -scheme Other`;

/** A process in a snapshot: started `start` ms (host clock), `cpu` ms so far, program `name`. */
const at = (start: number, cpu: number, name = 'p') => ({ start, cpu, name });

test('doubletake and the device are not other work; their children neither', () => {
  expect(others(parsePs(ps), 100, (command) => command.includes('ABCD/launchd_sim')).map((p) => p.pid)).toEqual([
    1, 300,
  ]);
});

test('cores between two snapshots: each process its delta, one new in the window whole', () => {
  const a = { at: 0, procs: new Map([[300, at(-100_000, 120_000, 'xcodebuild')]]) };
  const b = {
    at: 10_000,
    procs: new Map([
      [300, at(-100_000, 140_000, 'xcodebuild')],
      [301, at(4000, 5000, 'clang')],
    ]),
  };
  expect(coresBetween(a, b)).toBe(2.5);
});

test('an exiting process counts its last delta once, whatever ps prints for its command', () => {
  // macOS while an emulator's qemu exits: same pid and start, `(name)` as its command; procps: `[name] <defunct>`.
  const [before] = parsePs(' 500     1 10:00 10:00.00 /emu/qemu-system-aarch64 -avd a');
  const [after] = parsePs(' 500     1 10:05 10:01.50 (qemu-system-aarc)');
  if (!before || !after) throw new Error('unparsed');
  expect(after.command).toBe('(qemu-system-aarc)');
  const a = { at: 0, procs: new Map([[500, at(0 - before.ageMs, before.cpuMs)]]) };
  const b = { at: 5000, procs: new Map([[500, at(5000 - after.ageMs, after.cpuMs)]]) };
  // 1.5 s over 5 s, not its 601.5 s lifetime (which would read as 120 cores).
  expect(coresBetween(a, b)).toBe(0.3);
});

test('a worker that started in the window and is exiting still counts whole', () => {
  const a = { at: 0, procs: new Map() };
  const b = { at: 1000, procs: new Map([[600, at(300, 700, '(worker)')]]) };
  expect(coresBetween(a, b)).toBe(0.7);
});

test('a short burst shows in the busiest 5 s, not diluted over the block', () => {
  const quietSecond = { ms: 1000, cores: 0.5 };
  const intervals = [
    ...Array.from({ length: 10 }, () => quietSecond),
    ...Array.from({ length: 5 }, () => ({ ms: 1000, cores: 8 })),
    ...Array.from({ length: 10 }, () => quietSecond),
  ];
  expect(busiest(intervals, 5000)).toBe(8);
});

test('a counter that went back is a new process only when it can be one; else that interval counts 0', () => {
  // A long-running process whose total dipped (a thread exited between macOS's reads): 60 s to 59 s charges nothing.
  const old = { at: 10_000, procs: new Map([[400, at(-600_000, 60_000)]]) };
  expect(coresBetween(old, { at: 11_000, procs: new Map([[400, at(-600_000, 59_000)]]) })).toBe(0);
  // A pid reused by a process started in the window, within the start tolerance: its 0.3 s counts.
  const young = { at: 0, procs: new Map([[401, at(0, 900)]]) };
  expect(coresBetween(young, { at: 1000, procs: new Map([[401, at(500, 300)]]) })).toBe(0.3);
});

test('a reused pid (another start time) is a new process', () => {
  const a = { at: 0, procs: new Map([[400, at(-60_000, 60_000)]]) };
  const b = { at: 1000, procs: new Map([[400, at(500, 800)]]) };
  expect(coresBetween(a, b)).toBe(0.8);
});

test('a failing sample is held until stop, not thrown into the void', async () => {
  const watch = watchOthers(() => {
    throw new Error('ps failed');
  });
  const error = await watch.stop().then(
    () => '',
    (e: unknown) => String(e),
  );
  expect(error).toContain('ps failed');
});

test('a block records the mean beside the busiest 5 s', () => {
  const intervals = [
    ...Array.from({ length: 10 }, () => ({ ms: 1000, cores: 1 })),
    ...Array.from({ length: 5 }, () => ({ ms: 1000, cores: 4 })),
  ];
  expect(summarize(intervals)).toEqual({ mean: 2, busiest: 4, top: [], busiestTop: [] });
});

test('other work is named by program, summed over its processes', () => {
  const a = {
    at: 0,
    procs: new Map([
      [1, at(-9000, 1000, 'qemu-system-aarch64')],
      [2, at(-9000, 0, 'qemu-system-aarch64')],
    ]),
  };
  const b = {
    at: 2000,
    procs: new Map([
      [1, at(-9000, 2000, 'qemu-system-aarch64')],
      [2, at(-9000, 1000, 'qemu-system-aarch64')],
      [3, at(500, 3000, 'java')],
    ]),
  };
  const byProgram = new Map<string, number>();
  addByProgram(a, b, byProgram);
  expect(programOf('/Applications/Android Studio.app/Contents/jbr/bin/java')).toBe('java');
  expect(summarize([{ ms: 2000, cores: 2.5, programs: byProgram }]).top).toEqual([
    { name: 'java', cores: 1.5 },
    { name: 'qemu-system-aarch64', cores: 1 },
  ]);
});

test('the busiest 5 s names what used the most in them, not over the block', () => {
  const quiet = { ms: 1000, cores: 1, programs: new Map([['emulator', 1000]]) };
  const burst = {
    ms: 1000,
    cores: 6,
    programs: new Map([
      ['emulator', 1000],
      ['mds', 5000],
    ]),
  };
  const seen = summarize([...Array.from({ length: 20 }, () => quiet), ...Array.from({ length: 5 }, () => burst)]);
  expect(seen.top[0]?.name).toBe('emulator');
  expect(seen.busiestTop.map((t) => t.name)).toEqual(['mds', 'emulator']);
  expect(seen.busiest).toBe(6);
});
