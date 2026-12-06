import { run, sleep } from './sh.ts';

// Other work on the machine, measured from outside: every process's cumulative CPU time from `ps`, once a
// second, minus doubletake's own process tree and the device's (the root process that runs it, matched by
// `isDevice`, and everything below it). A steady background is shared by both sides of a pair; a burst is not.

type Proc = { pid: number; ppid: number; cpuMs: number; command: string; ageMs: number };
/** One process in a snapshot: when it started (host clock, to `ps`'s second), its CPU so far, its program. */
type Seen = { start: number; cpu: number; name: string; background?: boolean };

/**
 * DOUBLETAKE_IGNORE_BACKGROUND=1 on macOS: processes at background QoS (priority 4, e.g. builds under `taskpolicy -b`)
 * don't count as other work; the scheduler keeps them off the cores the app under test runs on. Validate with A/A runs.
 */
export const ignoringBackground = () =>
  process.platform === 'darwin' && process.env.DOUBLETAKE_IGNORE_BACKGROUND === '1';
/** CPU per process, by pid; a pid whose start moved is another process (a reused pid). */
export type CpuSnapshot = { at: number; procs: Map<number, Seen> };

/** "1:02.34", "1:02:03", "2-01:02:03" (ps time, macOS or procps) to ms. */
export function psTime(text: string): number {
  const [days, rest] = text.includes('-') ? text.trim().split('-') : ['0', text.trim()];
  const parts = (rest ?? '').split(':').map(Number);
  return Math.round((Number(days) * 86_400 + parts.reduce((total, part) => total * 60 + part, 0)) * 1000);
}

/** `ps -Ao pid=,ppid=,etime=,time=,command=` (macOS or procps): `etime` is how long ago the process started. */
export function parsePs(out: string): Proc[] {
  return out.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    return match
      ? [
          {
            pid: Number(match[1]),
            ppid: Number(match[2]),
            ageMs: psTime(match[3] ?? '0'),
            cpuMs: psTime(match[4] ?? '0'),
            command: match[5] ?? '',
          },
        ]
      : [];
  });
}

/** Processes outside doubletake's tree and the device's root process and its descendants. */
export function others(
  procs: readonly Proc[],
  self: number,
  isDevice: (command: string, pid: number) => boolean,
): Proc[] {
  const mine = new Set(procs.filter((p) => p.pid === self || isDevice(p.command, p.pid)).map((p) => p.pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs)
      if (!mine.has(p.pid) && mine.has(p.ppid)) {
        mine.add(p.pid);
        grew = true;
      }
  }
  return procs.filter((p) => !mine.has(p.pid));
}

export async function snapshot(isDevice: (command: string, pid: number) => boolean): Promise<CpuSnapshot> {
  // `comm` (the executable's path, last so it may hold spaces) names a program; `command` adds its arguments.
  const background = ignoringBackground();
  const [raw, comm] = await Promise.all([
    run('ps', ['-Ao', background ? 'pid=,ppid=,etime=,time=,pri=,command=' : 'pid=,ppid=,etime=,time=,command=']),
    run('ps', ['-Ao', 'pid=,comm=']),
  ]);
  // The priority comes from the same row as the CPU time, so a reused pid can't take another process's.
  const low = new Set<number>();
  const all = background
    ? {
        stdout: raw.stdout
          .split('\n')
          .map((line) => {
            const match = /^(\s*(\d+)\s+\d+\s+\S+\s+\S+)\s+(\d+)\s+(.*)$/.exec(line);
            if (!match) return line;
            if (Number(match[3]) <= 4) low.add(Number(match[2]));
            return `${match[1]} ${match[4]}`;
          })
          .join('\n'),
      }
    : raw;
  const exe = new Map(
    comm.stdout.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match ? [[Number(match[1]), match[2] ?? '']] : [];
    }),
  );
  const at = Date.now();
  const mine = others(parsePs(all.stdout), process.pid, isDevice);
  return {
    at,
    procs: new Map(
      mine.map((p) => [
        p.pid,
        {
          start: at - p.ageMs,
          cpu: p.cpuMs,
          name: programOf(exe.get(p.pid) ?? p.command.split(' ')[0] ?? ''),
          ...(low.has(p.pid) && { background: true }),
        },
      ]),
    ),
  };
}

/** `ps` gives start times to the second, read a moment apart: within this, two rows are one process. */
const SAME_START_MS = 2000;

/**
 * CPU each process used between two snapshots, ms. A process is its pid and start time, whatever `ps` prints for its
 * command (an exiting process shows `(name)`, a zombie `<defunct>`): one seen in both counts its delta once, one first
 * seen in `b` counts whole (from 0 when it started in the window; else its delta is unknown and counting it whole is
 * the cautious reading). One that started and exited between the two is lost, so snapshots must be close together.
 */
function used(a: CpuSnapshot, b: CpuSnapshot): [Seen, number, boolean][] {
  return [...b.procs].map(([pid, now]) => {
    const before = a.procs.get(pid);
    if (before === undefined || Math.abs(before.start - now.start) > SAME_START_MS)
      return [now, now.cpu, !!now.background];
    // Exempt only while background at both reads: a demoted or promoted process counts its delta.
    const bg = !!now.background && !!before.background;
    if (now.cpu >= before.cpu) return [now, now.cpu - before.cpu, bg];
    // A counter that went back (macOS sums live and exited threads apart, so a thread exiting between reads dips it)
    // is a new process only when it can be one: started around the window and no more CPU than time since; else 0.
    const fresh = now.start >= a.at - SAME_START_MS && now.cpu <= b.at - now.start;
    return [now, fresh ? now.cpu : 0, bg];
  });
}

/** Cores the other processes used between two snapshots (see `used`). */
export function coresBetween(a: CpuSnapshot, b: CpuSnapshot): number {
  // A background process's delta isn't counted; its baseline stays, so one promoted out of background counts its delta.
  const ms = used(a, b).reduce((sum, [, cpu, bg]) => sum + (bg ? 0 : cpu), 0);
  return ms / Math.max(1, b.at - a.at);
}

type Top = { name: string; cores: number }[];

/**
 * Other processes' CPU over a block, in cores: the mean and the busiest 5-second stretch, each with the three
 * programs (by executable name) that used the most in it.
 */
/** `busiestExcess`: the busiest 5 s of load above the steady baseline (`setSteady`), when one is set. */
export type Others = { mean: number; busiest: number; top: Top; busiestTop: Top; busiestExcess?: number };

/** One sampling interval: its length, other processes' cores, and CPU ms per program. */
export type Interval = { ms: number; cores: number; programs?: ReadonlyMap<string, number>; excess?: number };

/** The steady load of other programs measured at the experiment's start, in cores per program (DOUBLETAKE_BUSY_BASELINE). */
let steady: ReadonlyMap<string, number> | undefined;
export const setSteady = (load: ReadonlyMap<string, number> | undefined) => {
  steady = load;
};
export const steadyLoad = () => steady;

/**
 * Other programs' cores above their steady baseline: each program's use up to its own baseline is steady (an idle
 * emulator, a system service); anything above it, and any program new since, counts.
 */
export function excessCores(cores: number, programs: ReadonlyMap<string, number> | undefined, ms: number): number {
  if (!steady || !programs) return cores;
  let ok = 0;
  for (const [name, base] of steady) ok += Math.min(programs.get(name) ?? 0, base * ms);
  return Math.max(0, cores - ok / ms);
}

/** The file name of an executable's path: `/a/b c/qemu-system-aarch64` gives `qemu-system-aarch64`. */
export const programOf = (path: string) => path.split('/').pop() ?? '';

/** CPU ms per program between two snapshots, added into `into`. */
export function addByProgram(a: CpuSnapshot, b: CpuSnapshot, into: Map<string, number>): void {
  for (const [proc, ms, bg] of used(a, b)) if (ms && !bg) into.set(proc.name, (into.get(proc.name) ?? 0) + ms);
}

export function watchOthers(isDevice: (command: string, pid: number) => boolean): { stop(): Promise<Others> } {
  const state: { running: boolean; error?: unknown } = { running: true };
  const intervals: Interval[] = [];
  const loop = (async () => {
    let previous = await snapshot(isDevice);
    while (state.running) {
      await sleep(1000);
      const next = await snapshot(isDevice);
      const programs = new Map<string, number>();
      addByProgram(previous, next, programs);
      const ms = next.at - previous.at;
      const cores = coresBetween(previous, next);
      intervals.push({ ms, cores, programs, ...(steady && { excess: excessCores(cores, programs, ms) }) });
      previous = next;
    }
  })().catch((error: unknown) => {
    // Held until stop(), so a failed `ps` never ends the process mid-block.
    state.error = error;
  });
  return {
    async stop() {
      state.running = false;
      await loop;
      if (state.error) throw state.error;
      return summarize(intervals);
    },
  };
}

/** The three programs that used the most over these intervals, in cores. */
function topOf(intervals: readonly Interval[]): Top {
  const ms = Math.max(
    1,
    intervals.reduce((sum, i) => sum + i.ms, 0),
  );
  const total = new Map<string, number>();
  for (const i of intervals) for (const [name, cpu] of i.programs ?? []) total.set(name, (total.get(name) ?? 0) + cpu);
  return [...total]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, cpu]) => ({ name, cores: cpu / ms }));
}

export function summarize(intervals: readonly Interval[]): Others {
  const ms = Math.max(
    1,
    intervals.reduce((sum, i) => sum + i.ms, 0),
  );
  const mean = intervals.reduce((sum, i) => sum + i.cores * i.ms, 0) / ms;
  const window = busiestWindow(intervals, 5000);
  return {
    mean,
    busiest: window.cores,
    top: topOf(intervals),
    busiestTop: topOf(intervals.slice(window.from, window.to)),
    ...(intervals.some((i) => i.excess !== undefined) && {
      busiestExcess: busiestWindow(
        intervals.map((i) => ({ ...i, cores: i.excess ?? i.cores })),
        5000,
      ).cores,
    }),
  };
}

/** The highest average over any run of consecutive intervals spanning at least `span` ms (or all of them). */
export function busiest(intervals: readonly Interval[], span: number): number {
  return busiestWindow(intervals, span).cores;
}

/** The busiest run of intervals, `intervals.slice(from, to)`, and its average cores. */
function busiestWindow(intervals: readonly Interval[], span: number): { cores: number; from: number; to: number } {
  let best = { cores: 0, from: 0, to: 0 };
  for (let i = 0; i < intervals.length; i++) {
    let ms = 0;
    let work = 0;
    let j = i;
    for (; j < intervals.length && ms < span; j++) {
      const interval = intervals[j];
      if (!interval) break;
      ms += interval.ms;
      work += interval.cores * interval.ms;
    }
    const cores = work / Math.max(1, ms);
    if ((ms >= span || i === 0) && (cores > best.cores || i === 0)) best = { cores, from: i, to: j };
  }
  return best;
}
