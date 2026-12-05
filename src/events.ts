import { type Hitches, hitchesIn, noHitches } from './frames.ts';

// The marker protocol: one line per event, `[doubletake] <kind> <t> …`, with t the app's Date.now() when
// it happened. Any app can write it: the RN SDK (sdk/index.ts) through React Native's logger, a native app
// through os_log or android.util.Log. The host reads it from the log, whatever the logger put before it.
//   s <t> <families>   the app started reporting; families: f (JS frames), n (network), u (UI frames), or -
//   m <t> <name>       a mark
//   f <t> <missed> <late ms>   a JS frame that came late
//   u <t> <missed> <late ms>   a UI frame due at t came late ms later: a hitch (the Swift SDK's CADisplayLink)
//   k <t>              the display link's vsync at t: every hitch due before it has been written
//   r <t> <bytes>      a request finished
//   p <t> <ms>         a React commit (profiling builds)
// Apps without the SDK can mark moments with `[perf-mark] <name> <t>` (the marks protocol in the README).

/**
 * One SDK line; `pid` is the writing process when the log says it (os_log and logcat do). A mark with `os`
 * is a platform's own log line (a process start, a first frame), timed by the log, not by the app.
 */
export type SdkEvent = (
  | { kind: 'start'; t: number; frames: boolean; network: boolean; ui: boolean }
  | { kind: 'mark'; t: number; name: string; os?: true }
  | { kind: 'frame'; t: number; missed: number; late: number }
  | { kind: 'hitch'; t: number; missed: number; late: number }
  | { kind: 'beat'; t: number }
  | { kind: 'request'; t: number; bytes: number }
  | { kind: 'commit'; t: number; ms: number }
  /** A touch the app's UI framework dispatched (down, move or up), timed by its log. */
  | { kind: 'touch'; t: number }
) & { pid?: number };

export type Counters = {
  dropped: number;
  stall: number;
  requests: number;
  bytes: number;
  commits: number;
  render: number;
  hitches: Hitches;
};

const PERF_MARK = /\[perf-mark\] ([\w.-]+) (\d+(?:\.\d+)?)/;

export function parseSdkLine(text: string): SdkEvent | null {
  const perf = PERF_MARK.exec(text);
  if (perf?.[1] && perf[2]) return { kind: 'mark', t: Number(perf[2]), name: perf[1] };
  const prefix = text.indexOf('[doubletake] ');
  if (prefix < 0) return null;
  const [kind, time, a, b] = text
    .slice(prefix + 13)
    .trim()
    .split(/\s+/);
  const t = Number(time);
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(t)) return null;
  if (kind === 's') {
    const has = (family: string) => a?.includes(family) ?? false;
    return { kind: 'start', t, frames: has('f'), network: has('n'), ui: has('u') };
  }
  if (kind === 'm' && a) return { kind: 'mark', t, name: a };
  if (kind === 'k') return { kind: 'beat', t };
  if ((kind === 'f' || kind === 'u') && Number.isFinite(x) && Number.isFinite(y))
    return { kind: kind === 'f' ? 'frame' : 'hitch', t, missed: x, late: y };
  if (kind === 'r' && Number.isFinite(x)) return { kind: 'request', t, bytes: x };
  if (kind === 'p' && Number.isFinite(x)) return { kind: 'commit', t, ms: x };
  return null;
}

/** Lines from process `pid`, or every line when the log does not say which process wrote it. */
export function ofProcess(events: readonly SdkEvent[], pid: number): SdkEvent[] {
  return events.filter((e) => e.pid === undefined || e.pid === pid);
}

/**
 * What happened in [from, to] (device clock), in the app process that started at `launched`: only that
 * process's own start lines count, so a launch that never reports is refused, not read as zeros. A React Native
 * app may write two (the JS SDK's and the Swift SDK's): their families add up.
 */
export function countersIn(
  events: readonly SdkEvent[],
  from: number,
  to: number,
  launched: number,
): { counters: Counters; frames: boolean; network: boolean; ui: boolean } | undefined {
  const starts = events.filter((e) => e.kind === 'start' && e.t >= launched && e.t <= to);
  const first = starts[0];
  if (!first) return undefined;
  const has = (family: 'frames' | 'network' | 'ui') => starts.some((s) => s.kind === 'start' && s[family]);
  const counters: Counters = {
    dropped: 0,
    stall: 0,
    requests: 0,
    bytes: 0,
    commits: 0,
    render: 0,
    hitches: noHitches(),
  };
  for (const e of events) {
    if (e.t < Math.max(from, first.t) || e.t > to) continue;
    if (e.kind === 'frame') {
      counters.dropped += e.missed;
      counters.stall += e.late;
    } else if (e.kind === 'request') {
      counters.requests++;
      counters.bytes += e.bytes;
    } else if (e.kind === 'commit') {
      counters.commits++;
      counters.render += e.ms;
    }
  }
  const lates = events.flatMap((e) => (e.kind === 'hitch' ? [e] : []));
  counters.hitches = hitchesIn(lates, Math.max(from, first.t), to);
  return { counters, frames: has('frames'), network: has('network'), ui: has('ui') };
}

/** The first time each mark was written in [from, to]. */
export function marksIn(events: readonly SdkEvent[], from: number, to: number): Map<string, number> {
  const marks = new Map<string, number>();
  for (const e of events)
    if (e.kind === 'mark' && e.t >= from && e.t <= to && !marks.has(e.name)) marks.set(e.name, e.t);
  return marks;
}
