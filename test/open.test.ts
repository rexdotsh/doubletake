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
      values: { 'cpu.js': 50, 'mark.home': 100, 'mark.feed': 250 },
      window: { from: 1_000_000, to: 1_001_000 },
      offset: 40,
      taps: [{ at: 1_000_300, first: 30, settle: 120 }],
      trace: '/x/input.pftrace',
    }),
    JSON.stringify({ case: 'old', block: 'p1', role: 'head', run: 0, values: {} }),
  ].join('\n'),
);

test('runs without a window (older experiments) are left out', () => {
  expect(runs).toHaveLength(1);
  expect(runs[0]?.trace).toBe('/x/input.pftrace');
});

test('the timeline has a track per block, and its runs, marks, phases, taps and CPU on the device clock', () => {
  const device = { platform: 'android' as const, name: 'emu', os: '16', id: 'e', host: 'h' };
  const variants = [{ role: 'head' as const, label: 'after', appId: 'a', spec: 'a.apk' }];
  const appended = new Uint8Array([10, 0]);
  const trace = timelineTrace({ id: 'exp_1', device, variants }, runs, [], [appended]);
  expect([...trace.subarray(trace.length - 2)]).toEqual([10, 0]);
  const packets = [...fields(trace.subarray(0, trace.length - 2))].map((f) => f.b ?? new Uint8Array());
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
    'cpu.js (% of a core)',
  ]);
  const events = packets.flatMap((p) => {
    const e = get(p, 11)?.b;
    return e ? [{ ts: (get(p, 8)?.v ?? 0) / 1e6, clock: get(p, 58)?.v, type: get(e, 9)?.v, name: name(e, 23), e }] : [];
  });
  expect(events.every((e) => e.clock === 1)).toBe(true);
  const begins = events.filter((e) => e.type === 1).map((e) => [e.name, e.ts]);
  // The device clock is the host's plus the block's offset (40 ms).
  expect(begins).toEqual([
    ['run 0', 1_000_040],
    ['home→feed', 1_000_140],
    ['tap 1', 1_000_340],
    ['tap 1 settles', 1_000_340],
  ]);
  expect(events.filter((e) => e.type === 3).map((e) => [e.name, e.ts])).toEqual([
    ['home', 1_000_140],
    ['feed', 1_000_290],
  ]);
  const cpu = events.filter((e) => e.type === 4).map((e) => get(e.e, 44)?.v);
  expect(cpu).toEqual([5, 0]);
  // With a device trace appended, no clock snapshot of its own; without one, it makes the wall clock the trace's.
  expect(packets.some((p) => get(p, 6))).toBe(false);
  const alone = timelineTrace({ id: 'exp_1', device, variants }, runs, [], []);
  expect([...fields(alone)].some((f) => f.b && get(f.b, 6))).toBe(true);
});
