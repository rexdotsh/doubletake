import type { Late } from './frames.ts';
import type { Change } from './interaction.ts';

// Just enough of a Perfetto trace for tap latency: touch-downs from Android's input trace (API 35+) and an app's
// frames from SurfaceFlinger's FrameTimeline, read without trace_processor. Field numbers are from Perfetto's
// protos (trace_packet, clock_snapshot, frameworks_native_trace_packet, winscope android_input_event).

/** The trace config: frame timelines, and input events for taps, nothing else. */
export const traceConfig = (taps: boolean) => `buffers { size_kb: 16384 fill_policy: DISCARD }
${taps ? 'data_sources { config { name: "android.input.inputevent" android_input_event_config { mode: TRACE_MODE_TRACE_ALL } } }\n' : ''}data_sources { config { name: "android.surfaceflinger.frametimeline" } }
duration_ms: 600000
`;

type Field = { n: number; v: number; bytes?: Uint8Array };

function varint(buf: Uint8Array, at: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  for (let i = at; i < buf.length; i++) {
    const b = buf[i] ?? 0;
    // Plain arithmetic: nanosecond clocks since boot stay far below 2^53.
    value += (b & 0x7f) * scale;
    scale *= 128;
    if (b < 0x80) return [value, i + 1];
  }
  throw new Error('a Perfetto trace ends inside a varint: the file is cut short');
}

function* fields(buf: Uint8Array): Generator<Field> {
  let at = 0;
  while (at < buf.length) {
    const [key, next] = varint(buf, at);
    at = next;
    const n = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      const [v, after] = varint(buf, at);
      at = after;
      yield { n, v };
    } else if (wire === 2) {
      const [length, after] = varint(buf, at);
      if (after + length > buf.length)
        throw new Error('a Perfetto trace field runs past its end: the file is cut short');
      yield { n, v: length, bytes: buf.subarray(after, after + length) };
      at = after + length;
    } else if (wire === 1) {
      const view = new DataView(buf.buffer, buf.byteOffset + at, 8);
      yield { n, v: view.getUint32(0, true) + view.getUint32(4, true) * 2 ** 32 };
      at += 8;
    } else if (wire === 5) {
      yield { n, v: new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, true) };
      at += 4;
    } else
      throw new Error(`a Perfetto trace has wire type ${wire}: not a trace, or a format this reader does not know`);
  }
}

/** The fields of a message as a map from number to its last value, or every value for `repeated`. */
function message(buf: Uint8Array): Map<number, Field[]> {
  const out = new Map<number, Field[]>();
  for (const f of fields(buf)) out.set(f.n, [...(out.get(f.n) ?? []), f]);
  return out;
}
const one = (m: Map<number, Field[]>, n: number) => m.get(n)?.at(-1);

const REALTIME = 1;
const MONOTONIC = 3;
const BOOTTIME = 6;
const ACTION_DOWN = 0;
const SOURCE_TOUCHSCREEN = 0x1002;
const PRESENT_DROPPED = 4;
const FINAL_FLUSH_FAILED = 2;
const PRESENT_UNKNOWN = 5;

/**
 * What a trace says about taps and one app's frames, in ms of CLOCK_MONOTONIC (input events' own clock).
 * `realtime`: CLOCK_MONOTONIC minus the device's wall clock, ms, to place a host-timed moment on the trace;
 * `boottime`: CLOCK_MONOTONIC minus CLOCK_BOOTTIME, ms, to place a touch on a recording's frame clock.
 * `hitches`: the app's late frames, due at their deadline, in the display's refresh period `vsync` (ms). `coverage`:
 * when every data source had started and the session stopped, the last actual (not expected) FrameTimeline event,
 * and any data the session lost, to tell a window the trace saw from one it did not.
 */
export type InputTrace = {
  downs: number[];
  frames: Change[];
  realtime: number;
  boottime: number;
  hitches: Late[];
  vsync?: number;
  /** Why lateness has no refresh period to count in, when it has none. */
  noRefresh?: string;
  coverage: { started?: number; stopped?: number; last?: number; loss?: string };
};

/**
 * Reads touch-downs (every touchscreen ACTION_DOWN, in order) and the frames of process `pid`, each from its
 * start to its display frame's present (a surface frame's own end is only its buffer being ready). A dropped
 * frame was never shown and is left out; one whose present is unknown (an invalid fence, where SurfaceFlinger
 * writes its own CPU time) or whose display frame is missing is kept as `unverified`, so a tap it could have
 * answered is refused rather than timed from a later frame.
 */
export function parseInputTrace(trace: Uint8Array, pid: number, vsync?: number): InputTrace {
  const packets = [...fields(trace)].filter((f) => f.n === 1 && f.bytes).map((f) => message(f.bytes ?? trace));
  // Packet timestamps are in their sequence's default clock (BOOTTIME unless set): map them to MONOTONIC.
  const clocks = new Map<number, number>();
  let primary = BOOTTIME;
  for (const p of packets) {
    const snapshot = one(p, 6)?.bytes;
    if (!snapshot || clocks.size) continue;
    const s = message(snapshot);
    primary = one(s, 2)?.v ?? BOOTTIME;
    for (const c of s.get(1) ?? []) {
      const clock = message(c.bytes ?? trace);
      const id = one(clock, 1)?.v;
      const t = one(clock, 2)?.v;
      if (id !== undefined && t !== undefined) clocks.set(id, t);
    }
  }
  const mono = clocks.get(MONOTONIC);
  const wall = clocks.get(REALTIME);
  const boot = clocks.get(BOOTTIME);
  if (mono === undefined || wall === undefined || boot === undefined)
    throw new Error('the trace has no clock snapshot with CLOCK_MONOTONIC, CLOCK_REALTIME and CLOCK_BOOTTIME');
  const defaults = new Map<number, number>();
  const toMs = (ts: number, clock: number) => {
    const at = clocks.get(clock);
    if (at === undefined) throw new Error(`the trace times a packet with clock ${clock}, which its snapshot lacks`);
    return (ts - at + mono) / 1e6;
  };
  const downs: Down[] = [];
  const dispatched = new Set<number>();
  // Open frames by cookie: an app's surface frames (start, display frame token, own token), its expected surface
  // frames (own token) and every actual and expected display frame (token).
  type Surface = { begun: number; token: number; unknown: boolean; surface?: number };
  const open = new Map<
    number,
    | Surface
    | { display: number; unknown: boolean }
    | { expected: number; begun: number }
    | { slot: number; begun: number }
  >();
  const surfaces: Surface[] = [];
  const presents = new Map<number, { t: number; unknown: boolean }>();
  const dropped = new Set<number>();
  const deadlines = new Map<number, { begun: number; end: number }>();
  const slots = new Map<number, { begun: number; end: number }>();
  const coverage: InputTrace['coverage'] = {};
  const sequences = new Set<number>();
  for (const p of packets) {
    const sequence = one(p, 10)?.v ?? 0;
    // A writer flags the first packet of every sequence as after a drop; any later flag is real loss.
    if (sequences.has(sequence) && (one(p, 42)?.v ?? 0) !== 0)
      coverage.loss ??= `a packet dropped on sequence ${sequence}`;
    sequences.add(sequence);
    const stats = one(p, 35)?.bytes;
    if (stats) coverage.loss ??= traceLoss(message(stats));
    const packetDefaults = one(p, 59)?.bytes;
    if (packetDefaults) defaults.set(sequence, one(message(packetDefaults), 58)?.v ?? primary);
    const ts = one(p, 8)?.v;
    const clock = one(p, 58)?.v ?? defaults.get(sequence) ?? primary;
    const input = inputEvent(p);
    if (input) {
      const event = message(input);
      const motion = one(event, 1)?.bytes ?? one(event, 2)?.bytes;
      const dispatch = one(event, 5)?.bytes;
      const sent = dispatch && one(message(dispatch), 1)?.v;
      if (sent !== undefined) dispatched.add(sent);
      if (motion) {
        const m = message(motion);
        const time = one(m, 2)?.v;
        if (
          ((one(m, 4)?.v ?? -1) & 0xff) === ACTION_DOWN &&
          ((one(m, 3)?.v ?? 0) & SOURCE_TOUCHSCREEN) === SOURCE_TOUCHSCREEN &&
          time !== undefined
        )
          downs.push({ t: time / 1e6, id: one(m, 1)?.v, device: one(m, 5)?.v, display: one(m, 6)?.v, at: position(m) });
      }
    }
    if (ts === undefined) continue;
    const t = toMs(ts, clock);
    const service = one(p, 69)?.bytes;
    if (service) {
      const s = message(service);
      if (one(s, 1)?.v) coverage.started = t;
      if (one(s, 5)?.v) coverage.stopped = t;
    }
    const timeline = one(p, 76)?.bytes;
    if (!timeline) continue;
    // Expected frames carry predicted times, possibly ahead of the trace's end: only actual events show coverage.
    const seen = () => (coverage.last = Math.max(coverage.last ?? t, t));
    const event = message(timeline);
    const surface = one(event, 4)?.bytes;
    if (surface) {
      const a = message(surface);
      const [cookie, token, present] = [one(a, 1)?.v, one(a, 3)?.v, one(a, 6)?.v];
      if (one(a, 4)?.v === pid && present !== PRESENT_DROPPED && cookie !== undefined && token !== undefined)
        open.set(cookie, { begun: t, token, unknown: present === PRESENT_UNKNOWN, surface: one(a, 2)?.v });
    }
    const expected = one(event, 3)?.bytes;
    if (expected) {
      const x = message(expected);
      const [cookie, token] = [one(x, 1)?.v, one(x, 2)?.v];
      if (one(x, 4)?.v === pid && cookie !== undefined && token !== undefined)
        open.set(cookie, { expected: token, begun: t });
    }
    const slot = one(event, 1)?.bytes;
    if (slot) {
      const x = message(slot);
      const [cookie, token] = [one(x, 1)?.v, one(x, 2)?.v];
      if (cookie !== undefined && token !== undefined) open.set(cookie, { slot: token, begun: t });
    }
    const display = one(event, 2)?.bytes;
    if (display) {
      seen();
      const d = message(display);
      const [cookie, token, present] = [one(d, 1)?.v, one(d, 2)?.v, one(d, 4)?.v];
      if (cookie !== undefined && token !== undefined && present !== PRESENT_DROPPED)
        open.set(cookie, { display: token, unknown: present === PRESENT_UNKNOWN });
      else if (token !== undefined) dropped.add(token);
    }
    const frameEnd = one(event, 5)?.bytes;
    const cookie = frameEnd ? one(message(frameEnd), 1)?.v : undefined;
    const started = cookie === undefined ? undefined : open.get(cookie);
    if (cookie === undefined || !started) continue;
    open.delete(cookie);
    if ('display' in started || 'token' in started) seen();
    if ('display' in started) presents.set(started.display, { t, unknown: started.unknown });
    else if ('expected' in started) deadlines.set(started.expected, { begun: started.begun, end: t });
    else if ('slot' in started) slots.set(started.slot, { begun: started.begun, end: t });
    else surfaces.push(started);
  }
  // A start whose end packet never came (lost, or past the trace's end) is a frame of unknown present.
  for (const started of open.values()) if ('token' in started) surfaces.push({ ...started, unknown: true });
  const frames = surfaces.flatMap(({ begun, token, unknown }): Change[] => {
    if (dropped.has(token)) return [];
    const present = presents.get(token);
    if (!present) return [{ begun, shown: begun, unverified: true }];
    return unknown || present.unknown ? [{ begun, shown: present.t, unverified: true }] : [{ begun, shown: present.t }];
  });
  return {
    downs: oneEach(downs, dispatched),
    frames: frames.toSorted((a, b) => a.shown - b.shown),
    realtime: (mono - wall) / 1e6,
    boottime: (mono - boot) / 1e6,
    hitches: hitches(surfaces, deadlines, slots, presents, dropped, vsync),
    vsync,
    coverage,
  };
}

/**
 * The first loss a TraceStats packet shows for this session: packets the service rejected as invalid, a final flush
 * that failed, or data its buffers discarded or overwritten before reading, or a writer lost. (Its chunks and
 * patches discarded are the service's, across every session.)
 */
function traceLoss(stats: Map<number, Field[]>): string | undefined {
  const invalid = one(stats, 10)?.v;
  if (invalid) return `${invalid} invalid packets`;
  if (one(stats, 15)?.v === FINAL_FLUSH_FAILED) return 'the final flush failed';
  for (const b of stats.get(1) ?? []) {
    const buffer = message(b.bytes ?? new Uint8Array());
    const lost = {
      'bytes overwritten': one(buffer, 13)?.v,
      'chunks overwritten': one(buffer, 3)?.v,
      'chunks discarded': one(buffer, 18)?.v,
      'packets lost by a writer': one(buffer, 19)?.v,
      'ABI violations': one(buffer, 9)?.v,
    };
    for (const [what, n] of Object.entries(lost)) if (n) return `${n} ${what}`;
  }
  return undefined;
}

/**
 * A frame's lateness in the display's refresh periods: from its deadline (its expected surface frame's end) to the
 * expected start of the display frame that showed it (the app was late), plus that display frame's present against
 * its own expected end (the composition or the fence was late, or early), the signed parts summed before rounding.
 * An app's budget may be longer than one refresh: lateness counts from its deadline. A dropped frame was never
 * shown; one whose present, deadline or display frame is unknown, or with no refresh period, is `unverified`.
 */
function hitches(
  surfaces: readonly { begun: number; token: number; unknown: boolean; surface?: number }[],
  deadlines: ReadonlyMap<number, { begun: number; end: number }>,
  slots: ReadonlyMap<number, { begun: number; end: number }>,
  presents: ReadonlyMap<number, { t: number; unknown: boolean }>,
  dropped: ReadonlySet<number>,
  vsync: number | undefined,
): Late[] {
  return surfaces.flatMap(({ begun, token, unknown, surface }): Late[] => {
    if (dropped.has(token)) return [];
    const due = surface === undefined ? undefined : deadlines.get(surface);
    const slot = slots.get(token);
    const present = presents.get(token);
    if (!due || !slot || !present || unknown || present.unknown || !vsync)
      return [{ t: due?.end ?? begun, missed: 0, late: 0, unverified: true }];
    const missed = Math.max(0, Math.round((slot.begun - due.end + present.t - slot.end) / vsync));
    return missed > 0 ? [{ t: due.end, missed, late: missed * vsync }] : [];
  });
}

type Down = { t: number; id?: number; device?: number; display?: number; at?: [number, number] };

/** The first pointer's x and y (axes 0 and 1, floats) of an AndroidMotionEvent. */
function position(m: Map<number, Field[]>): [number, number] | undefined {
  const pointer = one(m, 9)?.bytes;
  if (!pointer) return undefined;
  const axes = new Map(
    (message(pointer).get(1) ?? []).flatMap((f) => {
      const a = f.bytes && message(f.bytes);
      return a ? [[one(a, 1)?.v ?? 0, float(one(a, 2)?.v ?? 0)] as const] : [];
    }),
  );
  const [x, y] = [axes.get(0), axes.get(1)];
  return x === undefined || y === undefined ? undefined : [x, y];
}

function float(bits: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits, true);
  return view.getFloat32(0, true);
}

/**
 * Touch-down times, one per touch. With an overlay up (a system panel), Android logs a second ACTION_DOWN for the
 * same touch, with its own id, that no window was dispatched, its position withheld (0, 0). It is dropped only when
 * the trace shows it is the same touch: a dispatched twin with the same event time, device and display, at the same
 * position or none. Any other duplicate is kept, for the taps' count to refuse.
 */
function oneEach(downs: readonly Down[], dispatched: ReadonlySet<number>): number[] {
  const reached = (d: Down) => d.id !== undefined && dispatched.has(d.id);
  const twin = (d: Down, o: Down) =>
    o !== d &&
    reached(o) &&
    o.t === d.t &&
    d.device !== undefined &&
    o.device === d.device &&
    o.display === d.display &&
    d.at !== undefined &&
    ((d.at[0] === 0 && d.at[1] === 0) || (d.at[0] === o.at?.[0] && d.at[1] === o.at[1]));
  return downs
    .filter((d) => reached(d) || !downs.some((o) => twin(d, o)))
    .map((d) => d.t)
    .toSorted((a, b) => a - b);
}

/** The AndroidInputEvent of a packet: its own field before Android 16, inside winscope_extensions after. */
function inputEvent(p: Map<number, Field[]>): Uint8Array | undefined {
  const direct = one(p, 106)?.bytes;
  if (direct) return direct;
  const extensions = one(p, 112)?.bytes;
  return extensions ? one(message(extensions), 5)?.bytes : undefined;
}
