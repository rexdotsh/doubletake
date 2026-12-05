import { expect, test } from 'bun:test';
import { parseRuns, timelineTrace } from '../src/open.ts';

/** A minimal protobuf reader: each field's number with its varint value or bytes. */
function* fields(buf: Uint8Array): Generator<{ n: number; v: number; b?: Uint8Array }> {
  let at = 0;
  const varint = () => {
    let v = 0;
    let scale = 1;
    for (;;) {
      const byte = buf[at++] ?? 0;
      v += (byte & 0x7f) * scale;
      scale *= 128;
      if (byte < 0x80) return v;
    }
  };
  while (at < buf.length) {
    const key = varint();
    const wire = key & 7;
    const n = Math.floor(key / 8);
    if (wire === 0) yield { n, v: varint() };
    else if (wire === 2) {
      const length = varint();
      yield { n, v: length, b: buf.subarray(at, at + length) };
      at += length;
    } else if (wire === 1) {
      yield { n, v: new DataView(buf.buffer, buf.byteOffset + at, 8).getFloat64(0, true) };
      at += 8;
    } else throw new Error(`wire ${wire}`);
  }
}
const get = (buf: Uint8Array, n: number) => [...fields(buf)].find((f) => f.n === n);
const name = (buf: Uint8Array, n: number) => new TextDecoder().decode(get(buf, n)?.b);

const runs = parseRuns(
  [
    JSON.stringify({
      case: 'tap',
      block: 'p1',
      role: 'head',
      run: 0,
      warmup: false,
      values: { 'cpu.js': 50, 'cpu.time': 100, 'mark.home': 100, 'mark.feed': 250 },
      window: { from: 1_000_000, to: 1_001_000 },
      threads: { from: 999_900, to: 1_001_900 },
      offset: 40,
      clock: -500_000,
      taps: [{ at: 1_000_300, first: 30, settle: 120 }],
      trace: 'traces/0-tap-p1-head-0.pftrace',
    }),
    JSON.stringify({
      case: 'idle',
      block: 'p1',
      role: 'head',
      run: 0,
      values: {},
      window: { from: 1_002_000, to: 1_003_000 },
      offset: 40,
    }),
    JSON.stringify({ case: 'old', block: 'p1', role: 'head', run: 0, values: {} }),
  ].join('\n'),
);

test('runs without a window (older experiments) are left out', () => {
  expect(runs).toHaveLength(2);
  expect(runs[0]?.trace).toBe('traces/0-tap-p1-head-0.pftrace');
});

const device = { platform: 'android' as const, name: 'emu', os: '16', id: 'e', host: 'h' };
const variants = [{ role: 'head' as const, label: 'after', appId: 'a', spec: 'a.apk' }];
const packetsOf = (trace: Uint8Array) => [...fields(trace)].map((f) => f.b ?? new Uint8Array());
const eventsOf = (trace: Uint8Array) =>
  packetsOf(trace).flatMap((p) => {
    const e = get(p, 11)?.b;
    return e ? [{ ts: (get(p, 8)?.v ?? 0) / 1e6, clock: get(p, 58)?.v, type: get(e, 9)?.v, name: name(e, 23), e }] : [];
  });

test('captures appended together get their own packet sequences, the rest of each packet kept', () => {
  // Two captures, both writing sequence 1 (field 10 = 1) with a timestamp (field 8).
  const capture = new Uint8Array([10, 4, 0x50, 1, 0x40, 7]);
  const { trace } = timelineTrace({ id: 'exp_1', device, variants }, [], [], [capture, capture]);
  const appended = packetsOf(trace).slice(-2);
  expect(appended.map((p) => get(p, 10)?.v)).toEqual([0x10000, 0x10001]);
  expect(appended.map((p) => get(p, 8)?.v)).toEqual([7, 7]);
});

test("trace stats name the capture's renumbered sequences, so packet loss stays readable", () => {
  // A packet on sequence 3, then trace_stats (35) whose writer_stats (18) names sequence_id (1) 3.
  const packet = [0x50, 3];
  const stats = [0x9a, 2, 5, 0x92, 1, 2, 8, 3];
  const trace = new Uint8Array([10, packet.length, ...packet, 10, stats.length, ...stats]);
  const out = timelineTrace({ id: 'exp_1', device, variants }, [], [], [trace]).trace;
  const [p1, p2] = packetsOf(out).slice(-2);
  const writer = get(get(p2 ?? new Uint8Array(), 35)?.b ?? new Uint8Array(), 18)?.b ?? new Uint8Array();
  expect(get(p1 ?? new Uint8Array(), 10)?.v).toBe(0x10000);
  expect(get(writer, 1)?.v).toBe(0x10000);
});

test('without an appended capture, runs that had one go on the wall clock, which the trace maps', () => {
  const { trace } = timelineTrace({ id: 'exp_1', device, variants }, runs.slice(0, 1), [], []);
  expect(eventsOf(trace).every((e) => e.clock === 1)).toBe(true);
  expect(packetsOf(trace).some((p) => get(p, 6))).toBe(true);
});

test('a wall-clock jump between captures leaves runs without a capture out, never misplaced', () => {
  const jumped = parseRuns(
    [
      JSON.stringify({ case: 'a', block: 'p1', role: 'head', values: {}, window: { from: 1, to: 2 }, clock: -500_000 }),
      JSON.stringify({ case: 'a', block: 'p2', role: 'head', values: {}, window: { from: 3, to: 4 }, clock: -400_000 }),
      JSON.stringify({ case: 'b', block: 'p1', role: 'head', values: {}, window: { from: 5, to: 6 } }),
    ].join('\n'),
  );
  expect(timelineTrace({ id: 'exp_1', device, variants }, jumped, [], [new Uint8Array()]).unplaced).toBe(1);
  expect(
    timelineTrace({ id: 'exp_1', device, variants }, jumped.slice(0, 1).concat(jumped.slice(2)), [], []).unplaced,
  ).toBe(0);
});

test('the timeline has a track per block, and its runs, marks, phases, taps and CPU on the device clock', () => {
  const { trace } = timelineTrace({ id: 'exp_1', device, variants }, runs.slice(0, 1), [], [new Uint8Array()]);
  const packets = packetsOf(trace);
  const tracks = packets.flatMap((p) => {
    const d = get(p, 60)?.b;
    return d ? [name(d, 2)] : [];
  });
  expect(tracks).toEqual([
    'doubletake exp_1 · emu',
    'tap · p1 · after',
    'runs',
    'marks',
    'phases',
    'taps',
    'settle',
    'cpu.time (% of a core)',
    'cpu.js (% of a core)',
  ]);
  const events = eventsOf(trace);
  // A run with a capture is on the device's CLOCK_MONOTONIC: host + the block's offset (40 ms) + its clock (−500 s).
  expect(events.every((e) => e.clock === 3)).toBe(true);
  const begins = events.filter((e) => e.type === 1).map((e) => [e.name, e.ts]);
  expect(begins).toEqual([
    ['run 0', 500_040],
    ['home→feed', 500_140],
    ['tap 1', 500_340],
    ['tap 1 settles', 500_340],
  ]);
  expect(events.filter((e) => e.type === 3).map((e) => [e.name, e.ts])).toEqual([
    ['home', 500_140],
    ['feed', 500_290],
  ]);
  // cpu.time over the run's window (10% of a core); cpu.js over its thread reads' 2 s span (2.5%).
  const cpu = events.filter((e) => e.type === 4).map((e) => [e.ts, get(e.e, 44)?.v]);
  expect(cpu).toEqual([
    [500_040, 10],
    [501_040, 0],
    [499_940, 2.5],
    [501_940, 0],
  ]);
  // With a device trace appended, no clock snapshot of its own; without one, it makes the wall clock the trace's.
  expect(packets.some((p) => get(p, 6))).toBe(false);
  const alone = timelineTrace({ id: 'exp_1', device, variants }, runs.slice(1), [], []);
  expect(packetsOf(alone.trace).some((p) => get(p, 6))).toBe(true);
  expect(eventsOf(alone.trace).every((e) => e.clock === 1)).toBe(true);
});
