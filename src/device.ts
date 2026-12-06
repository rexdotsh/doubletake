import type { Platform } from './metrics.ts';
import { sleep, stop, stream } from './sh.ts';
import type { SdkEvent } from './events.ts';
import type { ThreadCpu } from './threads.ts';
import type { InputTrace } from './perfetto.ts';
import type { Element } from './axe.ts';

export type Launched = {
  /** When the app process started, host clock (ms since the epoch). */
  t0: number;
  pid: number;
  /** The platform's own time to first frame, when it gives one. */
  ttid?: number;
  /** Android: the process start on the device's boot clock (ms), verified to be this launch's; else why not. */
  bootStart?: number;
  startRefusal?: string;
  /** iOS: where `launch.visual` counts from, host clock: the process start. */
  origin?: number;
};

/** The ART state every block starts in (Android): an AOT compiler filter, or `none` to leave it alone. */
export const COMPILE_MODES = ['speed-profile', 'verify', 'speed', 'none'] as const;
export type CompileMode = (typeof COMPILE_MODES)[number];

type Memory = { endMiB?: number; peakMiB?: number };

/** A place on screen: fractions of it, `[0.5, 0.8]`, or `{ points: [x, y] }` (points on iOS, dp on Android). */
export type Point = [x: number, y: number] | { points: [x: number, y: number] };

/**
 * An element: an accessibility label (a string), or `{ id }` / `{ label }`, exact matches. `index` picks one of
 * several matches, counted from 0, top to bottom then left to right.
 */
export type Target = string | { id: string; index?: number } | { label: string; index?: number };

export type Action = { tap: Point | Target } | { swipe: { from: Point; to: Point; duration: number } };

export const isPoint = (at: Point | Target): at is Point =>
  Array.isArray(at) || (typeof at === 'object' && 'points' in at);

type Frames = { total: number; janky: number; p90: number; long?: number };

/** SDK lines from the app, collected while a block runs. */
export interface LogTap {
  readonly events: SdkEvent[];
  /** Resolves with the first matching event at or after `since` (device clock), once it arrives. */
  waitFor(match: (e: SdkEvent) => boolean, since: number, timeout: number): Promise<SdkEvent>;
  stop(): Promise<void>;
}

export interface Recording {
  /**
   * Host clock of the video's first frame, when the platform says it: simctl when it starts, screenrecord (Android
   * 14+) in the file's own frame clock, so on Android only once `stop()` returned.
   */
  readonly startedAt?: number;
  /** Android, once stopped: host clock minus the device's boot clock, from the same frame-clock sample. */
  readonly bootToHost?: number;
  /** Android, once stopped: the first frame on the device's boot clock (the recorder's own), for device-timed events. */
  readonly deviceStartedAt?: number;
  /** Stops recording and returns the local path of the video. */
  stop(): Promise<string>;
  /** Why the recording no longer shows the app (it moved to another display: a foldable opened), if it does not. */
  moved?(): Promise<string | undefined>;
}

export interface Device {
  readonly platform: Platform;
  readonly id: string;
  readonly name: string;
  readonly os: string;
  /** Whether a host process (its `ps` command line) is the root of this device: its launchd_sim or qemu. */
  isHostProcess(command: string, pid: number): boolean;
  /**
   * Puts the installed app in one ART state (Android) and returns the compiler filter it reads after, so both
   * sides start each block alike: JIT profiles from earlier blocks are cleared first.
   */
  compile?(appId: string, mode: CompileMode): Promise<string>;
  /** Status bar, animations: whatever makes runs and videos comparable. */
  prepare(): Promise<void>;
  appId(artifact: string): Promise<string>;
  /** A copy of a build under another bundle id, so both sides stay installed (iOS only). */
  clone?(artifact: string, appId: string, dir: string): Promise<string>;
  install(artifact: string): Promise<void>;
  uninstall(appId: string): Promise<void>;
  isInstalled(appId: string): Promise<boolean>;
  terminate(appId: string): Promise<void>;
  /** `origin`: also verify the process start `launch.visual` counts from (Android: Activity Manager's records). */
  launch(appId: string, origin?: boolean): Promise<Launched>;
  /** The process's user + system CPU time so far: cheap, read right at a window's edges. */
  cpuMs(pid: number): Promise<number>;
  /** Each thread's CPU time so far, as cheap as `cpuMs`: read at the window's edges for the per-thread metrics. */
  threads(pid: number): Promise<ThreadCpu[]>;
  memory(pid: number, appId: string): Promise<Memory>;
  logs(appId: string): Promise<LogTap>;
  /** Device clock minus host clock, ms. */
  clockOffset(): Promise<number>;
  record(path: string): Promise<Recording>;
  openUrl(url: string): Promise<void>;
  /** UI frames since the last reset, where the platform reports them. */
  frames?: { reset(appId: string): Promise<void>; read(appId: string): Promise<Frames> };
  /**
   * Taps and swipes in order: AXe on the iOS Simulator, adb on Android (an element through `uiautomator dump`; in
   * untimed steps, Maestro when the screen never goes idle). `alerts`: system prompt buttons to tap first when a
   * prompt covers the app (iOS). `sent` is called as each action's own command returns, with when it began and
   * returned (host clock), where actions go one command each. `timed`: inside a measured window.
   */
  input(
    appId: string,
    actions: readonly Action[],
    alerts?: readonly string[],
    sent?: (start: number, done: number) => void,
    timed?: boolean,
  ): Promise<void>;
  /**
   * Starts recording the app's frames, and touch-downs with `taps` (Android: a Perfetto trace), untimed, right
   * before a window; `stop` ends it after the window. Without it, tap latency comes from the log and a recording.
   */
  traceInput?(pid: number, taps: boolean): Promise<{ stop(keep?: string): Promise<InputTrace> }>;
  /** Reads what input needs (the screen's geometry) at an untimed moment, right before a timed window. */
  prepareInput?(): Promise<void>;
  /** What is on screen now: a PNG at `png`, and the accessibility tree's elements (points on iOS, pixels on Android). */
  look(png: string): Promise<{ elements: Element[]; system?: boolean }>;
}

/** A bundle id or package name, checked once at the edge: it is passed to adb's and simctl's shells. */
export function checkAppId(id: string): string {
  if (!/^[A-Za-z][\w.-]*$/.test(id)) throw new Error(`not an app id: ${JSON.stringify(id)}`);
  return id;
}

/** A measurement doubletake will not give, with the validator that refused it (exit 4). */
export class Refusal extends Error {
  readonly validator: string;
  constructor(validator: string, message: string) {
    super(message);
    this.validator = validator;
  }
}

/** Streams a log command, keeps the events `parse` finds in its lines (SDK lines, marks), and waits on them. */
export async function logTap(
  cmd: string,
  args: readonly string[],
  parse: (line: string) => SdkEvent | null,
): Promise<LogTap> {
  const events: SdkEvent[] = [];
  const waiters = new Set<() => void>();
  const child = stream(cmd, args, (line) => {
    const event = parse(line);
    if (!event) return;
    events.push(event);
    for (const wake of waiters) wake();
  });
  await sleep(LOG_ATTACH_MS);
  return {
    events,
    waitFor(match, since, timeout) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = events.find((e) => e.t >= since && match(e));
          if (!found) return;
          cleanup();
          resolve(found);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Refusal('NoMarker', `no matching SDK line within ${timeout} ms`));
        }, timeout);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    stop: () => stop(child),
  };
}

// A log stream misses lines written before it attaches; give it this long before the first launch.
const LOG_ATTACH_MS = 1500;
