import type { Platform } from './metrics.ts';

/** One thread of the app process: its CPU time so far (user + system). `main` is the process's first thread. */
export type ThreadCpu = { tid: number; name: string; ms: number; main: boolean };

export const THREAD_METRICS = ['cpu.js', 'cpu.ui', 'cpu.render', 'cpu.gc'];

// Exact thread names, read from React Native's and Hermes's sources and checked on a release build of each
// platform. A role whose thread is not among them is refused, never guessed from a near name.
const NAMES: Record<string, Partial<Record<Platform, readonly string[]>>> = {
  // Bridgeless (new architecture) first, then the bridge's.
  'cpu.js': {
    android: ['mqt_v_js', 'mqt_js'],
    ios: ['com.facebook.react.runtime.JavaScript', 'com.facebook.react.JavaScript'],
  },
  'cpu.render': { android: ['RenderThread'] },
  // Hermes's concurrent GC (Hades) runs its background collections on one thread; the rest is on the JS thread.
  'cpu.gc': { android: ['hades'], ios: ['hades'] },
};

/**
 * Parses `/proc/<pid>/task/<tid>/stat` lines (one per thread): utime + stime in clock ticks, as ms. The name
 * sits in parentheses and may hold spaces or parentheses itself, so the fields after it are found from its last
 * `)`.
 */
export function parseTaskStats(out: string, pid: number, ticksPerSecond: number): ThreadCpu[] {
  return out.split('\n').flatMap((line) => {
    const open = line.indexOf(' (');
    const close = line.lastIndexOf(')');
    if (open < 0 || close < open) return [];
    const tid = Number(line.slice(0, open));
    // After the name: state (field 3) … utime (14) and stime (15).
    const fields = line.slice(close + 2).split(' ');
    const ticks = Number(fields[11]) + Number(fields[12]);
    if (!Number.isInteger(tid) || !Number.isFinite(ticks)) return [];
    return [{ tid, name: line.slice(open + 2, close), ms: (ticks * 1000) / ticksPerSecond, main: tid === pid }];
  });
}

/**
 * Parses the iOS helper's `tid<TAB>ms<TAB>name` lines (a thread it could not read has no ms). The main thread is
 * the lowest id of all of them: when that one could not be read, no thread is main.
 */
export function parseThreadList(out: string): ThreadCpu[] {
  const rows = out.split('\n').flatMap((line) => {
    const [tid, ms, ...name] = line.split('\t');
    const t = { tid: Number(tid), ms: ms ? Number(ms) : Number.NaN, name: name.join('\t'), main: false };
    return line && Number.isInteger(t.tid) ? [t] : [];
  });
  const main = Math.min(...rows.map((t) => t.tid));
  const threads = rows.filter((t) => Number.isFinite(t.ms));
  for (const t of threads) t.main = t.tid === main;
  return threads;
}

/**
 * CPU per thread role over a window: each matching thread's time at the end minus at the start. A thread born in
 * the window counts whole; one born and gone between the edges is not seen; a role whose thread from the start is
 * gone at the end is refused, its CPU lost. Without `before`, from the process's start.
 */
export function threadCpu(
  platform: Platform,
  wanted: readonly string[],
  after: readonly ThreadCpu[],
  before?: readonly ThreadCpu[],
): { values: Record<string, number>; refused: Record<string, string> } {
  const values: Record<string, number> = {};
  const refused: Record<string, string> = {};
  if (before?.length === 0) {
    for (const m of wanted) refused[m] = 'NoThread: the thread read at the start of the window gave no readings';
    return { values, refused };
  }
  const start = new Map((before ?? []).map((t) => [t.tid, t.ms]));
  const spent = (t: ThreadCpu) => Math.max(0, t.ms - (start.get(t.tid) ?? 0));
  for (const metric of wanted) {
    if (metric === 'cpu.ui') {
      const main = after.find((t) => t.main);
      const opened = before?.find((t) => t.main);
      if (!main) refused[metric] = 'NoThread: the main thread could not be read';
      else if (before && opened?.tid !== main.tid)
        refused[metric] = 'NoThread: the main thread could not be read at both edges of the window';
      else values[metric] = spent(main);
      continue;
    }
    const names = NAMES[metric]?.[platform];
    if (!names) {
      refused[metric] = `NotOnThisPlatform: no ${metric.slice('cpu.'.length)} thread in the app process on ${platform}`;
      continue;
    }
    const matched = after.filter((t) => names.includes(t.name));
    const ended = (before ?? []).filter((t) => names.includes(t.name) && !after.some((a) => a.tid === t.tid));
    if (ended.length)
      refused[metric] =
        `ThreadEnded: ${ended.map((t) => `${t.name} (${t.tid})`).join(', ')} ended in the window, so its CPU is lost`;
    else if (matched.length) values[metric] = matched.reduce((sum, t) => sum + spent(t), 0);
    else refused[metric] = `NoThread: no thread named ${names.join(' or ')} (busiest: ${busiest(after)})`;
  }
  return { values, refused };
}

/** The app's busiest named threads, so a refusal shows what the runtime calls its threads. */
function busiest(threads: readonly ThreadCpu[]): string {
  return threads
    .filter((t) => t.name)
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, 5)
    .map((t) => `${t.name} ${Math.round(t.ms)} ms`)
    .join(', ');
}
