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
/**
 * Each UI-driving thing a timed window did, in order: a tap or swipe (a gesture), or another step that can move
 * the screen (launch, open, maestro, shell…), with when its command began and returned (host clock).
 */
export type Input = { kind: 'tap' | 'swipe' | 'step'; start?: number; done?: number };
/** A tap to time: its touch-down, and where its answer must have shown by (the next action, or the window's end). */
export type Tap = { at: number; until: number };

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
    const inWindow = changes.filter((c) => !c.unverified && c.begun >= tap && c.shown > tap && c.shown <= until);
    const [head] = inWindow;
    // An unconfirmed frame begun no later than the first confirmed one could have been the answer.
    if (unverified.some((c) => !head || c.begun <= head.begun))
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
 * The taps among `inputs`, from the app's touch dispatch times (host clock, sorted). UIKit's line does not say
 * the phase, so the pairing is strict: a dispatch belongs to the action whose command was running, or had
 * returned at most LOG_LAG_MS before; one that fits two actions, or none, refuses; and a tap must own exactly
 * two, its down and its up, else a late up could pass for the next tap's down. A tap is answered by the next action's
 * start, the last one by `end`.
 */
export function touchDowns(dispatches: readonly number[], inputs: readonly Input[], end: number): Tap[] {
  const spans = inputs.map(({ start, done }) => {
    if (start === undefined || done === undefined) throw new Error('an action sent in the window has no times');
    return [start, done + LOG_LAG_MS] as const;
  });
  const owner = dispatches.map((t) => {
    const fits = spans.flatMap(([from, to], k) => (t > from && t <= to ? [k] : []));
    if (fits.length > 1)
      throw new Refusal(
        'AmbiguousTouch',
        `a touch the app logged fits actions ${fits.map((k) => k + 1).join(' and ')}: leave a sleep between them`,
      );
    return fits[0];
  });
  const orphan = dispatches.findIndex((_, i) => owner[i] === undefined);
  if (orphan >= 0)
    throw new Refusal(
      'LateTouch',
      `the app logged a touch while no action's command ran (over ${LOG_LAG_MS} ms after one returned): whose touch it was cannot be told`,
    );
  return inputs.flatMap((input, k) => {
    if (input.kind !== 'tap') return [];
    const own = dispatches.filter((_, i) => owner[i] === k);
    const [at] = own;
    if (at === undefined)
      throw new Refusal(
        'NoTouch',
        `the app logged no touch for action ${k + 1}, a tap: a system prompt covered it, or another app was in front`,
      );
    if (own.length !== 2)
      throw new Refusal(
        'UnpairedTouch',
        `action ${k + 1}, a tap, has ${own.length} touches logged while it ran, not a down and an up: leave a sleep after each tap`,
      );
    return [{ at, until: inputs[k + 1]?.start ?? end }];
  });
}

/**
 * The taps among `inputs`, from every gesture's touch-down in order (one per tap or swipe). A tap is answered
 * by the next gesture's touch-down, or by the next step's start (`toTrace` maps a host time onto the trace's
 * clock), the last one by `cutoff`.
 */
export function tapDowns(
  gestureDowns: readonly number[],
  inputs: readonly Input[],
  cutoff: number,
  toTrace: (host: number) => number,
): Tap[] {
  const gestures = inputs.filter((i) => i.kind !== 'step').length;
  if (gestureDowns.length !== gestures)
    throw new Refusal(
      'InputMismatch',
      `the input trace has ${gestureDowns.length} touch-down${gestureDowns.length === 1 ? '' : 's'} for ${gestures} tap${gestures === 1 ? '' : 's'} and swipe${gestures === 1 ? '' : 's'} sent: something else touched the screen, or the trace lost events`,
    );
  let g = 0;
  return inputs.flatMap((input, k) => {
    if (input.kind === 'step') return [];
    const at = get(gestureDowns, g++);
    if (input.kind !== 'tap') return [];
    const next = inputs[k + 1];
    if (!next) return [{ at, until: cutoff }];
    if (next.kind !== 'step') return [{ at, until: get(gestureDowns, g) }];
    if (next.start === undefined) throw new Error('a step in the window has no start time');
    return [{ at, until: toTrace(next.start) }];
  });
}

/**
 * A tap's answer is often an eased fade whose first frames are faint, so a change here is finer than the visual
 * metrics' (24 levels on 1%): 8 gray levels on 0.25% of the screen, about a 40-point square on a phone.
 */
const TAP_LEVEL = 8;
const TAP_SHARE = 0.0025;

/**
 * When a recording's frames changed: each frame that differs from the last frame counted as a change (so a
 * slow fade still counts once it has moved far enough). `times` are the frames' own times, ms.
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
