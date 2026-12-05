import { expect, test } from 'bun:test';
import { countersIn, parseSdkLine } from '../src/events.ts';
import { hitchValues, hitchesIn } from '../src/frames.ts';
import { parseInputTrace, steadyRate } from '../src/perfetto.ts';

// A minimal protobuf writer for synthetic traces.
const varint = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const int = (field: number, v: number) => [...varint(field * 8), ...varint(v)];
const msg = (field: number, ...body: number[][]) => {
  const bytes = body.flat();
  return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
};
const packet = (...body: number[][]) => msg(1, ...body);
const ns = (ms: number) => Math.round(ms * 1e6);
// A FrameTimeline slice: a start event carrying `start`, then its end by cookie.
const slice = (kind: number, cookie: number, from: number, to: number, ...fields: number[][]) => [
  packet(int(8, ns(from)), msg(76, msg(kind, int(1, cookie), ...fields))),
  packet(int(8, ns(to)), msg(76, msg(5, int(1, cookie)))),
];
const V = 16.666666;

const PID = 42;
const CLOCKS = packet(msg(6, msg(1, int(1, 6), int(2, 0)), msg(1, int(1, 3), int(2, 0)), msg(1, int(1, 1), int(2, 0))));
/** The service's "all data sources started" event at `at` ms. */
const started = (at: number) => packet(int(8, ns(at)), int(10, 1), msg(69, int(1, 1)));
/** App frame `n`: budget `budget` ms ending at its deadline `dueAt`, shown in display frame `d`. */
const frame = (n: number, dueAt: number, d: number, budget = V) => [
  ...slice(3, 1000 + n, dueAt - budget, dueAt, int(2, n), int(3, d), int(4, PID)),
  ...slice(4, 2000 + n, dueAt - budget, dueAt, int(2, n), int(3, d), int(4, PID), int(6, 1)),
];
/** Display frame `d`, expected over one vsync from `slotAt`, presented `fence` ms after its expected end. */
const display = (d: number, slotAt: number, { present = 1, fence = -5 } = {}) => [
  ...slice(1, 3000 + d, slotAt, slotAt + V, int(2, d)),
  ...slice(2, 4000 + d, slotAt, slotAt + V + fence, int(2, d), int(3, 1), int(4, present)),
];
const bytes = (parts: number[][]) => new Uint8Array([CLOCKS, ...parts].flat());
/** A trace read with the display's refresh period V (as the device reads it at the run's edges). */
const trace = (...parts: number[][]) => parseInputTrace(bytes(parts), PID, V);

test('FrameTimeline: lateness in refresh periods, from the deadline to the display frame and its present', () => {
  const got = trace(
    started(0),
    // On time, one interval late, three late, a dropped display frame, a display frame the trace lacks.
    ...frame(1, 100, 11),
    ...display(11, 100),
    ...frame(2, 100 + V, 13),
    ...display(13, 100 + 2 * V),
    ...frame(3, 100 + 2 * V, 16),
    ...display(16, 100 + 5 * V),
    ...frame(4, 100 + 3 * V, 18),
    ...display(18, 100 + 8 * V, { present: 4 }),
    ...frame(5, 100 + 4 * V, 20),
    // In its scheduled display frame, but the fence signalled a vsync late; and a two-refresh budget, on time.
    ...frame(6, 100 + 10 * V, 26),
    ...display(26, 100 + 10 * V, { fence: V - 2 }),
    ...frame(7, 100 + 13 * V, 29, 2 * V),
    ...display(29, 100 + 13 * V),
    // Shown a refresh after its deadline, but that display frame presented a refresh early: the signed parts cancel.
    ...frame(8, 100 + 16 * V, 33),
    ...display(33, 100 + 17 * V, { fence: -V }),
  );
  expect(got.hitches.map((h) => h.missed)).toEqual([1, 3, 0, 1]);
  expect(got.hitches[2]?.unverified).toBe(true);
  const all = hitchesIn(got.hitches, 0, 1000);
  expect(all.dropped).toBe(5);
  expect(all.ms).toBeCloseTo(5 * V, 1);
  expect(all.worst).toBeCloseTo(3 * V, 1);
  // A window ending one interval into the 3-interval hitch keeps a third of it.
  expect(hitchesIn(got.hitches, 0, 100 + 3 * V).dropped).toBe(2);
  expect(hitchValues(all, 2000)['frames.hitch.ratio']).toBeCloseTo((5 * V) / 2, 1);
  expect(got.coverage).toEqual({ started: 0, last: expect.any(Number) });
  // Without the display's refresh period, a frame is never scored on time.
  const blind = parseInputTrace(bytes([...frame(1, 100, 11), ...display(11, 100)]), PID);
  expect(blind.hitches).toEqual([{ t: 100, missed: 0, late: 0, unverified: true }]);
});

test('a refresh-rate switch inside the window (60 → 120 → 60 Hz) is seen in the wake-ups, never scored at 60 Hz', () => {
  const at60 = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k * V);
  const boosted = [
    ...at60(0, 6),
    ...Array.from({ length: 6 }, (_, k) => 6 * V + (k + 1) * (V / 2)),
    ...at60(9 * V + V, 6),
  ];
  expect(steadyRate(boosted, V, 0, 20 * V)).toBe(false);
  // Outside the window it does not matter; idle stretches (several periods between wake-ups) are fine.
  expect(steadyRate(boosted, V, 10 * V, 20 * V)).toBe(true);
  expect(steadyRate([0, V, 4 * V, 5 * V + 0.8], V, 0, 10 * V)).toBe(true);
  expect(steadyRate([0, V, 1.6 * V], V, 0, 10 * V)).toBe(false);
  // The trace gives the wake-ups: expected display frames' starts, in order.
  expect(trace(...display(2, 50), ...display(1, 10)).slots).toEqual([10, 50]);
});

const stats = (field: number, n: number) => packet(int(10, 2), msg(35, msg(1, int(field, n))));
const topStats = (field: number, n: number) => packet(int(10, 2), msg(35, int(field, n)));
const drop = (seq: number, flag: number) => packet(int(10, seq), int(42, flag));
const stopped = (at: number) => packet(int(8, ns(at)), int(10, 1), msg(69, int(5, 1)));

test('FrameTimeline coverage: when the session started and stopped, the last actual event, and any loss', () => {
  // Only clock metadata: nothing says FrameTimeline ran.
  expect(trace().coverage).toEqual({});
  expect(trace(started(5), stopped(900), stats(13, 0)).coverage).toEqual({ started: 5, stopped: 900 });
  // An expected display frame predicted past the trace's end is not coverage; an actual one is.
  expect(trace(...slice(1, 1, 950, 966, int(2, 9))).coverage.last).toBeUndefined();
  expect(trace(...display(9, 950)).coverage.last).toBeCloseTo(950 + V - 5, 3);
  expect(trace(started(5), stats(18, 3)).coverage.loss).toBe('3 chunks discarded');
  expect(trace(topStats(10, 2)).coverage.loss).toBe('2 invalid packets');
  expect(trace(topStats(15, 2)).coverage.loss).toBe('the final flush failed');
  expect(trace(topStats(15, 1), topStats(8, 4)).coverage.loss).toBeUndefined();
  expect(trace(drop(7, 1)).coverage.loss).toBeUndefined();
  expect(trace(drop(7, 1), drop(7, 1)).coverage.loss).toBe('a packet dropped on sequence 7');
});

test('the Swift SDK reports hitches from when they were due; a window counts the part inside it', () => {
  expect(parseSdkLine('DTNative: [doubletake] u 9 2 33.3')).toEqual({ kind: 'hitch', t: 9, missed: 2, late: 33.3 });
  expect(parseSdkLine('[doubletake] s 5 u')).toMatchObject({ ui: true, frames: false });
  expect(parseSdkLine('[doubletake] k 7')).toEqual({ kind: 'beat', t: 7 });
  const lines = ['s 100 u', 's 200 fn', 'u 210 3 50', 'u 300 1 16.7', 'u 480 3 50'];
  const events = lines.map((l) => parseSdkLine(`[doubletake] ${l}`)).filter((e) => e !== null);
  const got = countersIn(events, 250, 500, 50);
  // React Native writes two start lines: their families add up.
  expect(got).toMatchObject({ ui: true, frames: true, network: true });
  // 10 of the first hitch's 50 ms, all of the second, 20 of the third.
  expect(got?.counters.hitches.dropped).toBe(3);
  expect(got?.counters.hitches.ms).toBeCloseTo(46.7, 5);
  expect(got?.counters.hitches.worst).toBe(20);
  expect(countersIn(events.slice(1), 250, 500, 50)?.ui).toBe(false);
});
