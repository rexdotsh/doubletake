import { expect, test } from 'bun:test';
import { perfPackets } from '../src/open-perf.ts';
import { mergeStats, openExperiment, parseRuns, timelineTrace } from '../src/open.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleperfSamples } from '../src/profile/native.ts';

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
const venc = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const int = (field: number, v: number) => [...venc(field * 8), ...venc(v)];
const msg = (field: number, ...body: number[][]) => {
  const b = body.flat();
  return [...venc(field * 8 + 2), ...venc(b.length), ...b];
};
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

test('a capture gone missing still counts toward a wall-clock jump; its run then has no clock to stand on', () => {
  const jumped = parseRuns(
    [
      JSON.stringify({ case: 'a', block: 'p1', role: 'head', values: {}, window: { from: 1, to: 2 }, clock: -500_000 }),
      JSON.stringify({ case: 'a', block: 'p2', role: 'head', values: {}, window: { from: 3, to: 4 }, clock: -400_000 }),
      JSON.stringify({ case: 'b', block: 'p1', role: 'head', values: {}, window: { from: 5, to: 6 } }),
    ].join('\n'),
  ).map((r, i) => Object.assign(r, { captured: i !== 1 }));
  expect(timelineTrace({ id: 'exp_1', device, variants }, jumped, [], [new Uint8Array()]).unplaced).toBe(2);
});

/** A TraceStats: one buffer_stats (1), a writer_stats (18) on buffer (4) 0, chunks_discarded (8), total_buffers (7). */
const statsOf = (lost: number) => [
  ...msg(1, int(1, lost)),
  ...msg(18, int(1, 5), int(4, 0)),
  ...int(8, lost),
  ...int(10, lost),
  ...int(7, 1),
];

test('two captures’ trace stats merge into one, buffers numbered on, writers pointing at their own buffer', () => {
  const merged = new Uint8Array(mergeStats([new Uint8Array(statsOf(3)), new Uint8Array(statsOf(2))]));
  const all = [...fields(merged)];
  expect(all.filter((f) => f.n === 1)).toHaveLength(2);
  expect(all.filter((f) => f.n === 18).map((f) => get(f.b ?? new Uint8Array(), 4)?.v)).toEqual([0, 1]);
  expect(all.find((f) => f.n === 7)?.v).toBe(2);
  // chunks_discarded (8) is the tracing service's total since it started: the largest, not a sum. invalid_packets
  // (10) counts the session's own: summed.
  expect(all.find((f) => f.n === 8)?.v).toBe(3);
  expect(all.find((f) => f.n === 10)?.v).toBe(5);
});

/** The wall clock in ms, around these samples. */
const WALL = 1_796_471_471_000;

const SAMPLES = `meta_info:
  app_type: profileable
sample:
  event_type: cpu-clock
  time: 1796471471122339421
  event_count: 1000000
  thread_id: 4706
  thread_name: RenderThread
  vaddr_in_file: 95c1e
  file: /apex/com.android.runtime/lib64/bionic/libc.so
  symbol: syscall
  callchain:
    vaddr_in_file: 1234
    file: /system/lib64/libhwui.so
    symbol: android::uirenderer::renderthread::RenderThread::threadLoop()
sample:
  event_type: cpu-clock
  time: 1796471471121000000
  event_count: 1000000
  thread_id: 4690
  thread_name: ubletake.compose
  vaddr_in_file: 10
  file: /data/app/base.apk
  symbol: Home
  callchain:
`;

test('simpleperf samples keep their wall-clock time to the microsecond, thread and stack, in time order', () => {
  const got = simpleperfSamples(SAMPLES);
  expect(got.map((s) => [s.ms, s.tid, s.thread])).toEqual([
    [1_796_471_471_121, 4690, 'ubletake.compose'],
    [1_796_471_471_122.3394, 4706, 'RenderThread'],
  ]);
  expect(got[1]?.frames.map((f) => f.name)).toEqual([
    'syscall',
    'android::uirenderer::renderthread::RenderThread::threadLoop()',
  ]);
});

test('samples become a process tree, interned stacks root first, and PerfSamples on the wall clock', () => {
  const samples = simpleperfSamples(SAMPLES);
  const packets = packetsOf(new Uint8Array(perfPackets(samples, 4690, 'dev.app', 0x20000)));
  expect(packets.every((p) => get(p, 10)?.v === 0x20000)).toBe(true);
  const interned = get(packets[0] ?? new Uint8Array(), 12)?.b ?? new Uint8Array();
  expect(get(packets[0] ?? new Uint8Array(), 13)?.v).toBe(1);
  const nameOf = new Map(
    [...fields(interned)]
      .filter((f) => f.n === 5)
      .map((f) => [get(f.b ?? new Uint8Array(), 1)?.v, name(f.b ?? new Uint8Array(), 2)]),
  );
  const frameName = new Map(
    [...fields(interned)]
      .filter((f) => f.n === 6)
      .map((f) => [get(f.b ?? new Uint8Array(), 1)?.v, nameOf.get(get(f.b ?? new Uint8Array(), 2)?.v)]),
  );
  const stacks = [...fields(interned)]
    .filter((f) => f.n === 7)
    .map((f) => [...fields(f.b ?? new Uint8Array())].filter((g) => g.n === 2).map((g) => frameName.get(g.v)));
  expect(stacks).toContainEqual(['android::uirenderer::renderthread::RenderThread::threadLoop()', 'syscall']);
  const tree = get(packets[1] ?? new Uint8Array(), 2)?.b ?? new Uint8Array();
  const threads = [...fields(tree)]
    .filter((f) => f.n === 2)
    .map((f) => [
      get(f.b ?? new Uint8Array(), 1)?.v,
      name(f.b ?? new Uint8Array(), 2),
      get(f.b ?? new Uint8Array(), 3)?.v,
    ]);
  expect(threads).toEqual([
    [4690, 'ubletake.compose', 4690],
    [4706, 'RenderThread', 4690],
  ]);
  const perf = packets
    .slice(2)
    .map((p) => ({ ts: get(p, 8)?.v, clock: get(p, 58)?.v, sample: get(p, 66)?.b ?? new Uint8Array() }));
  expect(perf.map((p) => [p.clock, get(p.sample, 2)?.v, get(p.sample, 3)?.v])).toEqual([
    [1, 4690, 4690],
    [1, 4690, 4706],
  ]);
});

/** A one-frame simpleperf sample of `syscall` at address `pc`. */
const syscallAt = (pc: string) =>
  `sample:\n  time: 1796471471121000000\n  thread_id: 1\n  thread_name: main\n  vaddr_in_file: ${pc}\n  file: /lib/libc.so\n  symbol: syscall\n  callchain:\n`;

test('frames keep their address: same-named functions at two addresses stay two frames, each with rel_pc', () => {
  const samples = simpleperfSamples(syscallAt('95c1e') + syscallAt('95c20'));
  const packets = packetsOf(new Uint8Array(perfPackets(samples, 1, 'dev.app', 0x20000)));
  const interned = get(packets[0] ?? new Uint8Array(), 12)?.b ?? new Uint8Array();
  const pcs = [...fields(interned)].filter((f) => f.n === 6).map((f) => get(f.b ?? new Uint8Array(), 4)?.v);
  expect(pcs).toEqual([0x95c1e, 0x95c20]);
});

test('wall-clock samples are left out, like runs without a capture, once the captures show the clock jumped', () => {
  const jumped = parseRuns(
    [
      JSON.stringify({
        case: 'a',
        block: 'p1',
        role: 'head',
        values: {},
        window: { from: WALL, to: WALL + 1 },
        clock: -500_000,
      }),
      JSON.stringify({
        case: 'a',
        block: 'p2',
        role: 'head',
        values: {},
        window: { from: WALL + 2, to: WALL + 3 },
        clock: -400_000,
      }),
    ].join('\n'),
  );
  const profiles = [{ samples: simpleperfSamples(SAMPLES), pid: 4690, app: 'dev.app' }];
  const out = timelineTrace({ id: 'exp_1', device, variants }, jumped, [], [new Uint8Array()], profiles);
  expect(out.unplacedProfiles).toBe(1);
  expect(packetsOf(out.trace).some((p) => get(p, 66))).toBe(false);
});

test('an experiment of profiled runs only opens, anchored at its first sample, the launched process alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubletake-open-'));
  try {
    const folder = join(dir, 'profiles', 'scroll');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'p0-head-native.txt'), SAMPLES);
    // The timeline file holds the launched process's samples only (report-sample --include-pid): here one.
    await writeFile(join(folder, 'p0-head-native.timeline.txt'), SAMPLES.split('sample:').slice(0, 2).join('sample:'));
    await writeFile(
      join(folder, 'p0-head-native.json'),
      JSON.stringify({ pid: 4690, app: 'dev.app', clock: 'realtime' }),
    );
    // A profile from before the timeline existed: no timeline file, so not drawn.
    await writeFile(join(folder, 'p1-base-native.txt'), SAMPLES);
    const got = await openExperiment(dir, { id: 'exp_1', device, variants });
    expect(got.runs).toBe(0);
    expect(got.profiles).toBe(1);
    expect(got.notes.join()).toContain('1 native profile without sample times');
    const packets = packetsOf(got.trace);
    expect(packets.some((p) => get(p, 6))).toBe(true);
    expect(packets.filter((p) => get(p, 66))).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
