import { Refusal } from './device.ts';
import { median } from './stats.ts';
import { get } from './util.ts';
import { type Region, changed, mask } from './visual.ts';

// Tap → screen latency. Each platform gives two lists in one clock: when each tap's finger touched, and when the
// screen changed. iOS: the app's own touch dispatch (its UIKit log) and the recording's frames; Android: the
// input trace's touch-downs and the app's presented frames (Perfetto). The rest is shared. Timing from the
// touch-down, not the lift: a press highlight answers the touch-down, often only after the lift.

export const INTERACTION_METRICS = ['interaction.p50', 'interaction.p95', 'interaction.n', 'interaction.settle'];
/** Below this many taps the 95th percentile is the slowest tap or the one next to it, not a tail. */
export const MIN_TAIL = 20;
/** A response has settled once nothing changed for this long. */
const STILL_MS = 300;

/**
 * Something visible: `shown` is when it reached the screen, `begun` the earliest it could reflect an input.
 * `unverified`: shown at an unknown time (Android's frame timeline could not confirm its present).
 */
export type Change = { begun: number; shown: number; unverified?: true };
/** One tap: ms from its touch-down to its first visible change, and to the last change before the screen held still. */
export type Response = { first: number; settle?: number; unknown?: true };
/** A tap sent in a timed window, in order, with when its command began and returned (host clock). */
export type Input = { start?: number; done?: number };
/** A tap to time: its touch-down, and where its answer must have shown by (the next action, or the window's end). */
export type Tap = { at: number; until: number };

/** A step between taps that may change the screen: how many taps were sent before it, and when it began. */
export type Move = { after: number; at: number };

/**
 * Each tap answered only before the first step that followed it in the run (tied by order, not by time; `at`
 * put on the taps' clock by `clock`). A step whose start reads at or before its tap's touch-down leaves that tap
 * no window it can be told from, so the tap metrics are refused.
 */
export function bounded(taps: readonly Tap[], moves: readonly Move[], clock = (t: number) => t): Tap[] {
  return taps.map((t, k) => {
    const move = moves.find((m) => m.after === k + 1);
    if (!move) return t;
    const at = clock(move.at);
    if (at <= t.at)
      throw new Refusal(
        'StepBeforeTouch',
        `the step after tap ${k + 1} began before the tap's touch-down was seen: leave a sleep after the tap`,
      );
    return { at: t.at, until: Math.min(t.until, at) };
  });
}

/** Nearest rank: always one of the measured values, never an interpolation past the slowest. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return get(sorted, Math.max(0, Math.ceil(p * sorted.length) - 1));
}

/**
 * Each tap's response, from taps and changes in one clock, changes sorted. A tap is answered only by changes
 * before its `until`, so a later action never answers it; a tap that changed nothing by then refuses every tap
 * metric, since dropping it would hide the slowest response.
 */
export function responses(taps: readonly Tap[], changes: readonly Change[]): Response[] {
  return taps.map(({ at: tap, until }, k) => {
    const unverified = changes.filter((c) => c.unverified && c.begun >= tap && c.begun < until);
    const inWindow = changes.filter((c) => !c.unverified && c.begun >= tap && c.shown > tap && c.shown < until);
    const [head] = inWindow;
    // An unconfirmed frame presents no earlier than it began: one begun before the first confirmed present could
    // have been the answer.
    if (unverified.some((c) => !head || c.begun < head.shown))
      throw new Refusal(
        'UnknownPresent',
        `tap ${k + 1} of ${taps.length}: the app drew a frame whose present time the trace could not confirm, so its first change cannot be timed`,
      );
    if (!head)
      throw new Refusal(
        'NoResponse',
        `tap ${k + 1} of ${taps.length} changed nothing on screen before the next action or the end of the run: does it hit a control, and is the step after it long enough?`,
      );
    if (unverified.length) return { first: head.shown - tap, unknown: true };
    let last = head.shown;
    for (const c of inWindow) {
      if (c.shown - last >= STILL_MS) break;
      last = c.shown;
    }
    const held = inWindow.some((c) => c.shown - last >= STILL_MS) || until - last >= STILL_MS;
    return { first: head.shown - tap, settle: held ? last - tap : undefined };
  });
}

/** The tap metrics of one run; anything it cannot defend is refused with the reason. */
export function interactionValues(
  measured: readonly Response[],
  values: Record<string, number>,
  refused: Record<string, string>,
): void {
  const n = measured.length;
  if (!n) {
    for (const m of INTERACTION_METRICS) refused[m] = 'NoTaps: the run sent no taps';
    return;
  }
  const firsts = measured.map((r) => r.first);
  values['interaction.n'] = n;
  values['interaction.p50'] = median(firsts);
  if (n >= MIN_TAIL) values['interaction.p95'] = percentile(firsts, 0.95);
  else
    refused['interaction.p95'] =
      `TailTooShort: ${n} tap${n === 1 ? '' : 's'} in the run; a 95th percentile needs at least ${MIN_TAIL} (repeat the tap)`;
  const unknown = measured.findIndex((r) => r.unknown);
  const unsettled = measured.findIndex((r) => r.settle === undefined);
  if (unknown >= 0)
    refused['interaction.settle'] =
      `UnknownPresent: after tap ${unknown + 1} the app drew a frame whose present time the trace could not confirm, so when the screen settled cannot be timed`;
  else if (unsettled < 0) values['interaction.settle'] = median(measured.map((r) => r.settle ?? 0));
  else
    refused['interaction.settle'] =
      `NotSettled: after tap ${unsettled + 1} the screen was still changing ${STILL_MS} ms before the next tap or the end: leave more time between taps, or ignore the animating region`;
}

/** Touches the app logged up to this long after the tap command returned still belong to that tap. */
const LOG_LAG_MS = 50;

/**
 * Each tap's touch-down, from the app's touch dispatch times (host clock, sorted). UIKit's line does not say the
 * phase, so the rule is strict and the run holds only taps (the bench validator says so): each tap's span is
 * its command's start to LOG_LAG_MS after it returned; a tap counts only with exactly two touches in its span
 * (its down and its up), spans must not overlap, and no touch may fall between them. Touches outside the first
 * span's start and the last one's end are not the run's. A tap is answered by the next tap's start, the last
 * one by `end`.
 */
export function touchDowns(dispatches: readonly number[], inputs: readonly Input[], end: number): Tap[] {
  const spans = inputs.map(({ start, done }) => {
    if (start === undefined || done === undefined) throw new Error('a tap sent in the window has no times');
    return [start, done + LOG_LAG_MS] as const;
  });
  for (let k = 1; k < spans.length; k++)
    if (get(spans, k)[0] < get(spans, k - 1)[1])
      throw new Refusal(
        'AmbiguousTouch',
        `taps ${k} and ${k + 1} were sent ${LOG_LAG_MS} ms apart or less: leave a sleep between taps`,
      );
  const [first, last] = [spans[0], spans.at(-1)];
  if (!first || !last) return [];
  const captured = dispatches.filter((t) => t > first[0] && t <= last[1]);
  const inGap = captured.find((t) => !spans.some(([from, to]) => t > from && t <= to));
  if (inGap !== undefined)
    throw new Refusal('LateTouch', `the app logged a touch between two taps' spans: whose touch it was cannot be told`);
  return spans.map(([from, to], k) => {
    const own = captured.filter((t) => t > from && t <= to);
    const [at] = own;
    if (at === undefined || own.length !== 2)
      throw new Refusal(
        own.length ? 'UnpairedTouch' : 'NoTouch',
        `tap ${k + 1} has ${own.length} touch${own.length === 1 ? '' : 'es'} logged in its span, not a down and an up: a system prompt covered it, another app was in front, or its log came late`,
      );
    return { at, until: inputs[k + 1]?.start ?? end };
  });
}

/**
 * Each tap's touch-down from the input trace (the run holds only taps), answered by the next one, the last by
 * the window's end. The trace spans more than the timed window: only touch-downs inside [from, to] are its taps.
 */
export function tapDowns(downs: readonly number[], inputs: readonly Input[], from: number, to: number): Tap[] {
  const mine = downs.filter((t) => t >= from && t <= to);
  if (mine.length !== inputs.length)
    throw new Refusal(
      'InputMismatch',
      `the input trace has ${mine.length} touch-down${mine.length === 1 ? '' : 's'} in the window for ${inputs.length} tap${inputs.length === 1 ? '' : 's'} sent: something else touched the screen, or the trace lost events`,
    );
  return mine.map((at, k) => ({ at, until: mine[k + 1] ?? to }));
}

/**
 * A tap's answer is often an eased fade whose first frames are faint, so a change here is finer than the visual
 * metrics' (24 levels on 1%): 8 gray levels on 0.25% of the screen, about a 40-point square on a phone.
 */
const TAP_LEVEL = 8;
const TAP_SHARE = 0.0025;

/**
 * When a recording's frames changed: each frame that differs from the last frame counted as a change (so a
 * slow fade still counts once it has moved far enough). `times` are the frames' own times, ms. A watched region is
 * cropped out of the video before it is made small, so these frames are only its pixels.
 */
export function screenChanges(
  frames: readonly Uint8Array[],
  times: readonly number[],
  ignore: readonly Region[] = [],
): Change[] {
  const keep = mask(ignore);
  const found: Change[] = [];
  let anchor = frames[0];
  for (let i = 1; i < frames.length; i++) {
    const frame = get(frames, i);
    if (!anchor || !changed(frame, anchor, keep, TAP_LEVEL, TAP_SHARE)) continue;
    found.push({ begun: get(times, i), shown: get(times, i) });
    anchor = frame;
  }
  return found;
}
