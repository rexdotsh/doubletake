import type { Bench, Case } from './bench.ts';
import { caseKind, ms } from './bench.ts';
import type { Device, LogTap, Recording } from './device.ts';
import { Refusal } from './device.ts';
import { countersIn, marksIn, ofProcess } from './events.ts';
import { type FlowState, launch, runSteps } from './flow.ts';
import { PROBE_METRICS, type ProbeDetail, type ProbeSession, probeValues } from './probe.ts';
import { THREAD_METRICS, threadCpu } from './threads.ts';
import {
  INTERACTION_METRICS,
  type Input,
  type Response,
  type Tap,
  interactionValues,
  responses,
  screenChanges,
  tapDowns,
  touchDowns,
} from './interaction.ts';
import { phaseMetric, phaseRefusal, phasesOf } from './timeline.ts';
import { sleep } from './sh.ts';
import { get } from './util.ts';
import {
  type Region,
  type Transition,
  VIDEO_FPS,
  decodeFrames,
  decodeTimed,
  lostEnd,
  transition,
  visualTimes,
} from './visual.ts';

type RunValues = Record<string, number>;
/** A failed run whose recorder may still be running: nothing measured after it would be valid, so it ends a check. */
export class RecorderStuck extends Error {}

/**
 * A run's recording, if filmed, and when its action began (host clock); `taps`: touch-downs to time on the
 * recording, or `responses` already timed from a trace.
 */
type Filmed = {
  recording?: Recording;
  action: number;
  window: { from: number; to: number };
  threads?: { from: number; to: number };
  clock?: number;
  probe?: ProbeDetail;
  taps?: Tap[];
  responses?: TimedResponse[];
};
/** A tap's response and its touch-down, host clock. */
type TimedResponse = Response & { at: number };
/** What a run started that must stop even when the run fails. */
type Filming = { recording?: Recording; trace?: { stop(): Promise<unknown> } };
/** A measured window and the start of the app process in it, device clock. */
type Window = { from: number; to: number; launched: number; pid: number };
export type RunResult = {
  values: RunValues;
  /** Metrics the run could not give, with the reason. */
  refused: Record<string, string>;
  /** `events`: the flashes and jumps a transition metric found, ms from the start of the video. */
  video?: { file: string; first: number; seconds: number; events?: Transition['events'] };
  /** What the app's probe saw in the window: renders by component, requests. */
  probe?: ProbeDetail;
  /** Each tap's response, ms from its touch-down (`at`, host clock), when the case measures taps. */
  taps?: TimedResponse[];
  /** The measured window, host clock (ms since the epoch); for a launch, from the process start. */
  window?: { from: number; to: number };
  /** Device clock minus host clock, ms, for this run's block. */
  offset?: number;
  /** The Android input trace this run recorded, kept for `doubletake open` (relative to the experiment). */
  trace?: string;
  /** When the per-thread CPU reads were taken (host clock): the span `cpu.js` and the like cover. */
  threads?: { from: number; to: number };
  /** Device CLOCK_MONOTONIC minus the device's wall clock, ms, from the run's input trace. */
  clock?: number;
};

export type RunContext = {
  device: Device;
  appId: string;
  bench: Bench;
  case: Case;
  tap: LogTap;
  offset: number;
  dir: string;
  /** Where this run's video goes, when the run is filmed. */
  video?: string;
  /** Where this run keeps its input trace, when it records one. */
  trace?: string;
  /** The app's probe, when the case declares probe metrics. */
  probe?: ProbeSession;
  /** Profilers around the window (`--profile`): only in untimed blocks. */
  profile?: RunProfile;
};

/** Called at a run's edges: `start` before the window (for a cold launch, before the launch), `stop` after it. */
export type RunProfile = {
  start(state: FlowState, cold: boolean): Promise<void>;
  launched(state: FlowState): Promise<void>;
  stop(state: FlowState): Promise<void>;
  /** Kills every profiler still running: the run failed between start and stop. */
  abort(): Promise<void>;
};

/** Log lines reach the host a few ms after they are written; wait this long after a window before reading it. */
const DRAIN_MS = 300;
const FRAME_METRICS = ['js.frames.dropped', 'js.stall'];
const NETWORK_METRICS = ['net.requests', 'net.bytes'];
const UI_FRAME_METRICS = [
  'frames.total',
  'frames.idle',
  'frames.long',
  'frames.janky',
  'frames.janky.pct',
  'frames.p90',
];

const VISUAL = ['launch.visual', 'visual.flashes', 'visual.freeze', 'visual.jumps'];
const TRANSITION_METRICS = ['visual.flashes', 'visual.freeze', 'visual.jumps'];

const declared = (c: Case, metrics: readonly string[]) =>
  [c.primary, ...(c.metrics ?? [])].filter((m) => metrics.includes(m));
const declares = (c: Case, metrics: readonly string[]) => declared(c, metrics).length > 0;

/**
 * A visual metric needs a recording of every run; so does a run asked to be filmed, and tap latency on a device
 * that cannot trace its frames (the iOS Simulator).
 */
export function filmed(c: Case, device: Pick<Device, 'traceInput'>): boolean {
  return declares(c, VISUAL) || c.launch?.visual === true || (declares(c, INTERACTION_METRICS) && !device.traceInput);
}

function refuse(refused: Record<string, string>, metrics: readonly string[], why: string): void {
  for (const m of metrics) refused[m] = why;
}

/** SDK counters for a window; families the app did not turn on are refused, never zero. */
function addSdk(values: RunValues, refused: Record<string, string>, ctx: RunContext, window: Window): void {
  const events = ofProcess(ctx.tap.events, window.pid);
  // The platform's own lines are marks only on a timeline, which also gives the phases between marks.
  const timeline = ctx.case.launch?.timeline === true;
  const marks = marksIn(
    events.filter((e) => e.kind !== 'mark' || !e.os || timeline),
    window.from,
    window.to,
  );
  for (const [name, at] of marks) values[`mark.${name}`] = at - window.from;
  const relative = new Map([...marks].map(([name, at]) => [name, at - window.from]));
  if (timeline) for (const p of phasesOf(relative)) values[phaseMetric(p.from, p.to)] = p.ms;
  for (const m of [ctx.case.primary, ...(ctx.case.metrics ?? [])]) {
    if (values[m] !== undefined) continue;
    if (m.startsWith('mark.')) refused[m] = `NoMarker: the run wrote no ${m.slice('mark.'.length)} mark`;
    else if (m.startsWith('phase.')) refused[m] = phaseRefusal(m, relative);
  }
  const got = countersIn(events, window.from, window.to, window.launched);
  if (!got) {
    refuse(
      refused,
      [...FRAME_METRICS, ...NETWORK_METRICS, 'react.commits', 'react.render'],
      'NoSdk: the app wrote no doubletake start line (call start() from the SDK)',
    );
    return;
  }
  const { counters } = got;
  if (got.frames) {
    values['js.frames.dropped'] = counters.dropped;
    values['js.stall'] = counters.stall;
  } else refuse(refused, FRAME_METRICS, 'NoSdk: the app started the SDK with frames off');
  if (got.network) {
    values['net.requests'] = counters.requests;
    values['net.bytes'] = counters.bytes;
  } else refuse(refused, NETWORK_METRICS, 'NoSdk: the app started the SDK with network off');
  if (counters.commits > 0) {
    values['react.commits'] = counters.commits;
    values['react.render'] = counters.render;
  } else
    refuse(
      refused,
      ['react.commits', 'react.render'],
      'NoProfiler: no React Profiler commits (a release build, or no onRender)',
    );
}

function addThreads(values: RunValues, refused: Record<string, string>, got: ReturnType<typeof threadCpu>): void {
  Object.assign(values, got.values);
  Object.assign(refused, got.refused);
}

async function addMemory(values: RunValues, ctx: RunContext, pid: number): Promise<void> {
  const memory = await ctx.device.memory(pid, ctx.appId);
  if (memory.peakMiB !== undefined) values['memory.peak'] = memory.peakMiB;
  if (memory.endMiB !== undefined) values['memory.end'] = memory.endMiB;
}

/** Stops a recording; a launch's video also gives launch.visual. Returns the clip and where its action starts. */
async function analyseVideo(
  recording: Recording,
  values: RunValues,
  refused: Record<string, string>,
  bench: Bench,
  c: Case,
  action: number,
  taps: Tap[] | undefined,
  video: string | undefined,
): Promise<Pick<RunResult, 'video' | 'taps'>> {
  const launchCase = caseKind(c) === 'launch';
  const still = recording.screenshot && video ? `${video}.end.png` : undefined;
  if (still) await recording.screenshot?.(still);
  // The recorder writes a frame only on a change: the screen stays as its last frame until the recording stops.
  const stoppedAt = Date.now();
  const file = await recording.stop().catch((error: unknown) => {
    throw new RecorderStuck(
      `the recording could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const frames = await decodeFrames(file);
  const seconds = frames.length / VIDEO_FPS;
  const [shot] = still ? await decodeFrames(still) : [];
  const last = frames.at(-1);
  if (shot && last && lostEnd(last, shot, bench.ignore)) {
    // Under load the simulator's recorder can drop its last frames when stopped: nothing timed on it would stand.
    refuse(
      refused,
      [
        ...(launchCase ? ['launch.visual'] : []),
        ...[...TRANSITION_METRICS, ...INTERACTION_METRICS].filter((m) => declares(c, [m])),
      ],
      `VideoTruncated: the recording's last frame is not the screen it stopped on (its recorder dropped its end, as it can under load), so nothing on it can be timed`,
    );
    return { video: { file, first: 0, seconds } };
  }
  const timed = taps ? await tapsOnVideo(file, recording, stoppedAt, taps, bench.ignore, values, refused) : undefined;
  let events: Transition['events'] | undefined;
  if (declares(c, TRANSITION_METRICS)) {
    // Without a video clock the clip starts a second before the action, so all of it is the transition.
    const from =
      recording.startedAt === undefined ? 0 : Math.round(((action - recording.startedAt) * VIDEO_FPS) / 1000);
    try {
      const t = transition(frames.slice(Math.max(0, from)), bench.ignore);
      values['visual.flashes'] = t.flashes;
      if (t.settled) {
        values['visual.freeze'] = t.freeze;
        values['visual.jumps'] = t.jumps;
      } else
        refuse(
          refused,
          ['visual.freeze', 'visual.jumps'],
          'NotSettled: the screen was still changing when the recording ended: hold longer, or ignore the animating region',
        );
      const offset = (Math.max(0, from) * 1000) / VIDEO_FPS;
      for (const e of t.events) e.at += offset;
      events = t.events;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      refuse(refused, TRANSITION_METRICS, `${error.validator}: ${error.message}`);
    }
  }
  if (recording.startedAt === undefined) {
    // No exact clock for the video's first frame (Android's screenrecord): time from the first change, once the
    // recorder's approximate start shows that change is the launch's (clockless).
    const launchAt = recording.startedNear === undefined ? undefined : action - recording.startedNear;
    const { first, visual, refusal } = clockless(frames, bench.ignore, launchCase, launchAt);
    if (launchCase && visual !== undefined) values['launch.visual'] = visual;
    if (launchCase && refusal) refused['launch.visual'] = refusal;
    return { video: { file, first, seconds, events }, taps: timed };
  }
  const at = Math.max(0, action - recording.startedAt);
  try {
    const visual = visualTimes(frames, bench.ignore, 1000, at);
    if (launchCase) values['launch.visual'] = visual.complete - at;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (launchCase) refused['launch.visual'] = `${error.validator}: ${error.message}`;
  }
  return { video: { file, first: at / 1000, seconds, events }, taps: timed };
}

/** Tap metrics from a recording with a clock: each touch-down (host clock) against the frames' own times. */
async function tapsOnVideo(
  file: string,
  recording: Recording,
  stoppedAt: number,
  taps: readonly Tap[],
  ignore: readonly Region[] | undefined,
  values: RunValues,
  refused: Record<string, string>,
): Promise<TimedResponse[] | undefined> {
  const startedAt = recording.startedAt;
  if (startedAt === undefined) throw new Error('tap latency from a recording needs its start clock');
  const { frames, times } = await decodeTimed(file);
  const changes = screenChanges(frames, times, ignore);
  return tapMetrics(
    () =>
      responses(
        taps.map((t) => ({ at: t.at - startedAt, until: t.until - startedAt })),
        changes,
      ),
    values,
    refused,
  )?.map((r, k) => Object.assign(r, { at: get(taps, k).at }));
}

function tapMetrics(measure: () => Response[], values: RunValues, refused: Record<string, string>) {
  try {
    const measured = measure();
    interactionValues(measured, values, refused);
    return measured;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refuse(refused, INTERACTION_METRICS, `${error.validator}: ${error.message}`);
    return undefined;
  }
}

/** How much earlier than the recorder's start says a launch's first change may show: its encoder start-up. */
const RECORDER_SLACK_MS = 300;

/**
 * `launch.visual` from a clip without an exact start clock: from the first change (the launch's first visible
 * response) to the frame after which the screen settles. `launchAt` (ms into the clip, from the recorder's
 * approximate start) is where the launch was issued: a change more than the recorder's start-up before it is
 * something else (an animated launcher, a widget), and the metric is refused rather than timed from it.
 * `first` is where the clip's action starts, in seconds.
 */
export function clockless(
  frames: readonly Uint8Array[],
  ignore: readonly Region[] = [],
  launchCase = true,
  launchAt?: number,
): { first: number; visual?: number; refusal?: string } {
  try {
    const visual = visualTimes(frames, ignore, launchCase ? 1000 : 0);
    if (!launchCase) return { first: visual.first / 1000 };
    if (launchAt === undefined)
      return {
        first: visual.first / 1000,
        refusal: 'NoVideoClock: this recorder gives no start time to align the launch with',
      };
    if (visual.first < launchAt - RECORDER_SLACK_MS)
      return {
        first: visual.first / 1000,
        refusal: `ChangeBeforeLaunch: the screen changed ${Math.round(visual.first)} ms into the recording, before the launch at ~${Math.round(launchAt)} ms`,
      };
    return { first: visual.first / 1000, visual: visual.complete - visual.first };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { first: 0, refusal: `${error.validator}: ${error.message}` };
  }
}

/** A cold launch: untimed setup, then the app is terminated and launched; times are from the process's start. */
async function launchRun(
  ctx: RunContext,
  state: FlowState,
  values: RunValues,
  refused: Record<string, string>,
  filming: Filming,
): Promise<Filmed> {
  const { device, appId } = ctx;
  const c = ctx.case;
  if (c.setup) await runSteps(c.setup, state);
  await device.terminate(appId);
  await sleep(500);
  let recording: Recording | undefined;
  if (ctx.video) {
    recording = await device.record(ctx.video);
    filming.recording = recording;
    await sleep(1000);
  }
  await ctx.profile?.start(state, true);
  const launched = await launch(state);
  await ctx.profile?.launched(state);
  const start = launched.t0 + ctx.offset;
  if (launched.ttid !== undefined) values['launch.ttid'] = launched.ttid;
  const until = c.launch?.until?.slice('mark:'.length);
  if (until) {
    const mark = await ctx.tap.waitFor(
      (e) => e.kind === 'mark' && e.name === until && (e.pid === undefined || e.pid === launched.pid),
      start,
      ms(c.launch?.timeout ?? '30s'),
    );
    values['launch.ttfd'] = mark.t - start;
  }
  await sleep(ms(c.launch?.hold ?? (recording ? '3s' : '1s')));
  await ctx.profile?.stop(state);
  values['cpu.time'] = await device.cpuMs(launched.pid);
  const end = Date.now() + ctx.offset;
  const threads = declared(c, THREAD_METRICS);
  // A launch's thread counters run from the process's start to this read.
  if (threads.length)
    addThreads(values, refused, threadCpu(device.platform, threads, await device.threads(launched.pid)));
  const threadsTo = Date.now();
  await sleep(DRAIN_MS);
  await addMemory(values, ctx, launched.pid);
  addSdk(values, refused, ctx, { from: start, to: end, launched: start, pid: launched.pid });
  refuse(refused, UI_FRAME_METRICS, 'NotForCase: UI frame counts are for run cases');
  if (declares(c, ['memory.growth'])) refused['memory.growth'] = 'NotForCase: memory growth is for run and idle cases';
  return {
    recording,
    action: launched.t0,
    window: { from: launched.t0, to: end - ctx.offset },
    threads: threads.length ? { from: launched.t0, to: threadsTo } : undefined,
  };
}

/** A run or idle case: untimed setup, then the timed steps (or the idle wait) between two CPU readings. */
async function windowRun(
  ctx: RunContext,
  state: FlowState,
  values: RunValues,
  refused: Record<string, string>,
  filming: Filming,
): Promise<Filmed> {
  const { device, appId } = ctx;
  const c = ctx.case;
  if (c.setup) await runSteps(c.setup, state);
  if (!state.launched) await launch(state);
  const pid = state.launched?.pid ?? 0;
  if (c.run) await device.prepareInput?.();
  const memoryBefore = declares(c, ['memory.growth']) ? (await device.memory(pid, appId)).endMiB : undefined;
  const recording = ctx.video ? await device.record(ctx.video) : undefined;
  filming.recording = recording;
  if (recording) await sleep(1000);
  // Thread reads stay outside the probe's and the frame counters' spans, which other metrics are measured over;
  // the probe's own calls to the app then fall inside the thread window, alike on both sides.
  // The input trace starts before and stops after the thread reads, so its start-up and its shutdown (a status bar
  // redraw, perfetto writing, a file pull) stay outside every measured span.
  const tapping = declares(c, INTERACTION_METRICS);
  const trace = tapping ? await traceInput(device, pid, refused) : undefined;
  filming.trace = trace;
  const threads = declared(c, THREAD_METRICS);
  const threadsFrom = Date.now();
  const threadsBefore = threads.length ? await device.threads(pid) : [];
  const inputs: Input[] = [];
  if (tapping) state.inputs = inputs;
  const probe = ctx.probe ? await probeCall(() => ctx.probe?.begin(), refused) : undefined;
  // A counter's snapshot is taken somewhere inside its adb call: time it at the call's midpoint.
  const resetAt = Date.now();
  await device.frames?.reset(appId);
  const framesFrom = (resetAt + Date.now()) / 2;
  const cpuBefore = await device.cpuMs(pid);
  await ctx.profile?.start(state, false);
  const start = Date.now();
  state.since = start + ctx.offset;
  if (c.idle) await sleep(ms(c.idle));
  else await runSteps(c.run ?? [], state);
  const end = Date.now();
  state.inputs = undefined;
  await ctx.profile?.stop(state);
  const cpu = (await device.cpuMs(pid)) - cpuBefore;
  // Frame counters keep counting: read them at the window's end, before the padding, drain and memory.
  const readAt = Date.now();
  const frames = await device.frames?.read(appId);
  const framesTo = (readAt + Date.now()) / 2;
  const span = { from: start + ctx.offset, to: end + ctx.offset };
  const probed = probe?.ok ? await probeCall(() => ctx.probe?.read(span), refused) : undefined;
  if (threads.length)
    addThreads(values, refused, threadCpu(device.platform, threads, await device.threads(pid), threadsBefore));
  const threadsTo = Date.now();
  const traced = await trace?.stop(ctx.trace);
  filming.trace = undefined;
  let downs: Tap[] = [];
  const timed = traced
    ? tapMetrics(
        () => {
          const onTrace = (t: number) => t + ctx.offset + traced.realtime;
          downs = tapDowns(traced.downs, inputs, onTrace(start), onTrace(end));
          return responses(downs, traced.frames);
        },
        values,
        refused,
      )?.map((r, k) => Object.assign(r, { at: get(downs, k).at - traced.realtime - ctx.offset }))
    : undefined;
  if (probed?.value) {
    const got = probed.value;
    for (const [m, v] of Object.entries(probeValues(got.detail))) if (!got.refused[m]) values[m] = v;
    Object.assign(refused, got.refused);
  }
  values['cpu.time'] = cpu;
  if (c.idle) values['cpu.idle'] = cpu / ((end - start) / 1000);
  else values['run.duration'] = end - start;
  if (recording) await sleep(1000);
  await sleep(DRAIN_MS);
  await addMemory(values, ctx, pid);
  if (declares(c, ['memory.growth'])) {
    const after = values['memory.end'];
    if (memoryBefore === undefined || after === undefined)
      refused['memory.growth'] = 'NoMemory: the platform gave no current memory reading';
    else values['memory.growth'] = after - memoryBefore;
  }
  if (frames) {
    values['frames.total'] = frames.total;
    if (c.idle) values['frames.idle'] = frames.total / ((framesTo - framesFrom) / 1000);
    else refused['frames.idle'] = 'NotForCase: frames at rest are for idle cases';
    if (frames.long === undefined) refused['frames.long'] = 'NoHistogram: gfxinfo printed no frame-time histogram';
    else values['frames.long'] = frames.long;
    values['frames.janky'] = frames.janky;
    if (frames.total > 0) values['frames.janky.pct'] = (100 * frames.janky) / frames.total;
    else refused['frames.janky.pct'] = 'NoFrames: the app rendered no frames in the run';
    values['frames.p90'] = frames.p90;
  } else
    refuse(refused, UI_FRAME_METRICS, 'NotOnThisPlatform: no UI frame counts on the iOS Simulator without Instruments');
  addSdk(values, refused, ctx, {
    from: start + ctx.offset,
    to: end + ctx.offset,
    launched: (state.launched?.t0 ?? 0) + ctx.offset,
    pid,
  });
  let taps: Tap[] | undefined;
  if (tapping && !device.traceInput) {
    const touches = ofProcess(ctx.tap.events, pid).flatMap((e) =>
      e.kind === 'touch' && e.t >= start + ctx.offset ? [e.t - ctx.offset] : [],
    );
    try {
      taps = touchDowns(
        touches.toSorted((a, b) => a - b),
        inputs,
        end,
      );
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      refuse(refused, INTERACTION_METRICS, `${error.validator}: ${error.message}`);
    }
  }
  return {
    recording,
    action: start,
    window: { from: start, to: end },
    threads: threads.length ? { from: threadsFrom, to: threadsTo } : undefined,
    clock: traced?.realtime,
    probe: probed?.value?.detail,
    taps,
    responses: timed,
  };
}

/** Starts the device's input trace, if it has one; a platform that cannot trace refuses the tap metrics. */
async function traceInput(device: Device, pid: number, refused: Record<string, string>) {
  try {
    return await device.traceInput?.(pid);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refuse(refused, INTERACTION_METRICS, `${error.validator}: ${error.message}`);
    return undefined;
  }
}

/** A probe call; an app that cannot answer refuses the probe metrics, it does not fail the run. */
async function probeCall<T>(call: () => Promise<T> | undefined, refused: Record<string, string>) {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refuse(refused, PROBE_METRICS, `${error.validator}: ${error.message}`);
    return { ok: false, value: undefined };
  }
}

/** One run of a case on an installed app; with `video`, the run is filmed (only filmed blocks pass one). */
export async function runOnce(ctx: RunContext): Promise<RunResult> {
  const values: RunValues = {};
  const refused: Record<string, string> = {};
  const state: FlowState = {
    device: ctx.device,
    appId: ctx.appId,
    tap: ctx.tap,
    dir: ctx.dir,
    since: Date.now() + ctx.offset,
    offset: ctx.offset,
    consumed: new Set(),
    alerts: ctx.bench.alerts,
  };
  const launchCase = caseKind(ctx.case) === 'launch';
  // A run that fails mid-recording still stops its recorder: the next run must not be measured beside it.
  const filming: Filming = {};
  let outcome: Filmed;
  try {
    outcome = launchCase
      ? await launchRun(ctx, state, values, refused, filming)
      : await windowRun(ctx, state, values, refused, filming);
  } catch (error) {
    await ctx.profile?.abort();
    await filming.trace?.stop().catch(() => undefined);
    if (filming.recording)
      await filming.recording.stop().catch((stopError: unknown) => {
        throw new RecorderStuck(
          `the run failed (${error instanceof Error ? error.message : String(error)}) and its recording could not be stopped: ${stopError instanceof Error ? stopError.message : String(stopError)}`,
        );
      });
    throw error;
  }
  const { recording, action, probe, taps, responses: traced, window, threads, clock } = outcome;
  const shot = recording
    ? await analyseVideo(recording, values, refused, ctx.bench, ctx.case, action, taps, ctx.video)
    : undefined;
  return {
    values,
    refused,
    video: shot?.video,
    probe,
    taps: traced ?? shot?.taps,
    window,
    threads,
    clock,
    offset: ctx.offset,
  };
}
