import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Experiment } from './store.ts';
import { isRecord } from './util.ts';

// One Perfetto trace of an experiment: a track per block with its runs, marks, phases, taps and per-thread CPU,
// written as hand-encoded protobuf (TrackDescriptor and TrackEvent packets), plus each Android input trace the
// runs kept, appended with their packet sequences renumbered so captures never share one. A run with a capture
// is placed on the device's CLOCK_MONOTONIC (its capture says how that relates to the wall clock); others on the
// device's wall clock (CLOCK_REALTIME). Perfetto maps both through the captures' clock snapshots.

const REALTIME = 1;
const MONOTONIC = 3;
const BOOTTIME = 6;
const SEQUENCE = 0x7d7d;
const SLICE_BEGIN = 1;
const SLICE_END = 2;
const INSTANT = 3;
const COUNTER = 4;

// BigInt: nanoseconds since the epoch pass 2^53.
const varint = (n: number | bigint): number[] => {
  const out: number[] = [];
  let v = typeof n === 'bigint' ? n : BigInt(Math.max(0, Math.round(n)));
  while (v >= 128n) {
    out.push(Number(v % 128n) | 128);
    v /= 128n;
  }
  out.push(Number(v));
  return out;
};
/** Ms to ns, exact to the microsecond. */
const ns = (ms: number) => BigInt(Math.round(ms * 1000)) * 1000n;
const int = (field: number, v: number | bigint) => [...varint(field * 8), ...varint(v)];
const bytes = (field: number, body: readonly number[]) => [...varint(field * 8 + 2), ...varint(body.length), ...body];
const text = (field: number, s: string) => bytes(field, [...Buffer.from(s)]);
const double = (field: number, v: number) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return [...varint(field * 8 + 1), ...b];
};

/** One annotation on a slice: a number or a string. */
const annotation = (name: string, v: number | string) =>
  bytes(4, [...text(10, name), ...(typeof v === 'number' ? double(5, v) : text(6, v))]);

type Args = Record<string, number | string>;

class Writer {
  readonly out: number[] = [];
  private next = 1;
  /** The clock the next events are on. */
  clock = REALTIME;

  private packet(body: number[]) {
    this.out.push(...bytes(1, [...int(10, SEQUENCE), ...body]));
  }

  track(name: string, parent?: number, counter?: true): number {
    const uuid = this.next++;
    this.packet(
      bytes(60, [
        ...int(1, uuid),
        ...text(2, name),
        ...(parent ? int(5, parent) : []),
        ...(counter ? bytes(8, []) : []),
      ]),
    );
    return uuid;
  }

  private event(ms: number, body: number[]) {
    this.packet([...int(8, ns(ms)), ...int(58, this.clock), ...bytes(11, body)]);
  }

  slice(track: number, name: string, from: number, to: number, args: Args = {}) {
    const notes = Object.entries(args).flatMap(([k, v]) => annotation(k, v));
    this.event(from, [...int(9, SLICE_BEGIN), ...int(11, track), ...text(23, name), ...notes]);
    this.event(Math.max(from, to), [...int(9, SLICE_END), ...int(11, track)]);
  }

  instant(track: number, name: string, at: number) {
    this.event(at, [...int(9, INSTANT), ...int(11, track), ...text(23, name)]);
  }

  counter(track: number, at: number, value: number) {
    this.event(at, [...int(9, COUNTER), ...int(11, track), ...double(44, value)]);
  }

  /** A snapshot that makes the wall clock the trace's clock, when no device trace brings its own. */
  clockSnapshot(ms: number) {
    const clock = (id: number) => bytes(1, [...int(1, id), ...int(2, ns(ms))]);
    this.out.push(...bytes(1, [...int(10, SEQUENCE), ...bytes(6, [...clock(REALTIME), ...clock(BOOTTIME)])]));
  }
}

type Run = {
  case: string;
  block: string;
  role: string;
  run: number;
  warmup: boolean;
  values: Record<string, number>;
  window?: { from: number; to: number };
  offset?: number;
  clock?: number;
  threads?: { from: number; to: number };
  taps?: { at: number; first: number; settle?: number }[];
  trace?: string;
};
type Block = { case: string; block: string; role: string; started?: number; ended?: number; others: Args };

function lines(source: string): Record<string, unknown>[] {
  return source
    .split('\n')
    .filter((l) => l.trim())
    .map((l): unknown => JSON.parse(l))
    .filter(isRecord);
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The runs of runs.ndjson that carry their window (experiments from before the timeline do not). */
export function parseRuns(source: string): Run[] {
  return lines(source).flatMap((r): Run[] => {
    const window = isRecord(r.window) ? { from: num(r.window.from), to: num(r.window.to) } : undefined;
    if (window?.from === undefined || window.to === undefined) return [];
    const values = Object.fromEntries(
      Object.entries(isRecord(r.values) ? r.values : {}).flatMap(([k, v]) => {
        const n = num(v);
        return n === undefined ? [] : [[k, n]];
      }),
    );
    const taps = (Array.isArray(r.taps) ? r.taps : []).filter(isRecord).flatMap((t) => {
      const [at, first] = [num(t.at), num(t.first)];
      return at === undefined || first === undefined ? [] : [{ at, first, settle: num(t.settle) }];
    });
    return [
      {
        case: str(r.case),
        block: str(r.block),
        role: str(r.role),
        run: num(r.run) ?? 0,
        warmup: r.warmup === true,
        values,
        window: { from: window.from, to: window.to },
        offset: num(r.offset),
        clock: num(r.clock),
        threads:
          isRecord(r.threads) && num(r.threads.from) !== undefined && num(r.threads.to) !== undefined
            ? { from: num(r.threads.from) ?? 0, to: num(r.threads.to) ?? 0 }
            : undefined,
        taps,
        trace: typeof r.trace === 'string' ? r.trace : undefined,
      },
    ];
  });
}

/** cpu.time spans the run's window; the thread roles span their own reads. */
const THREAD_CPU = ['cpu.js', 'cpu.ui', 'cpu.gc', 'cpu.render'];

/** A wall-clock change between captures this large means a run without a capture cannot be placed by its clock. */
const WALL_JUMP_MS = 1;

/**
 * Renumbers a capture's packet sequences through `ids`, so captures appended together never share one: each
 * packet's own (field 10) and the ones its trace stats name (trace_stats 35, writer_stats 18, sequence_id 1),
 * where Perfetto reads packet loss.
 */
function resequence(trace: Uint8Array, ids: () => number): Uint8Array {
  const seen = new Map<number, number>();
  const renumber = (old: number) => {
    const id = seen.get(old) ?? ids();
    seen.set(old, id);
    return id;
  };
  /** A copy of `buf` with field `n` (a varint) renumbered, or the nested message at `path` rewritten likewise. */
  const rewrite = (buf: Uint8Array, path: readonly number[], n: number): number[] => {
    const body: number[] = [];
    for (const g of raw(buf)) {
      if (!path.length && g.n === n && g.wire === 0) body.push(...int(n, renumber(g.value)));
      else if (path.length && g.n === path[0] && g.wire === 2)
        body.push(...bytes(g.n, rewrite(buf.subarray(g.body, g.end), path.slice(1), n)));
      else body.push(...buf.subarray(g.start, g.end));
    }
    return body;
  };
  const out: number[] = [];
  for (const f of raw(trace)) {
    if (f.n !== 1 || f.wire !== 2) {
      out.push(...trace.subarray(f.start, f.end));
      continue;
    }
    const packet = new Uint8Array(rewrite(trace.subarray(f.body, f.end), [], 10));
    out.push(...bytes(1, rewrite(packet, [35, 18], 1)));
  }
  return new Uint8Array(out);
}

/** Each field of a message: number, wire type, where it starts and ends, where its body starts, a varint's value. */
function* raw(
  buf: Uint8Array,
): Generator<{ n: number; wire: number; start: number; body: number; end: number; value: number }> {
  let at = 0;
  const read = () => {
    let v = 0;
    let scale = 1;
    for (;;) {
      if (at >= buf.length) throw new Error('a Perfetto trace ends inside a varint: the file is cut short');
      const b = buf[at++] ?? 0;
      v += (b & 0x7f) * scale;
      scale *= 128;
      if (b < 0x80) return v;
    }
  };
  while (at < buf.length) {
    const start = at;
    const key = read();
    const wire = key & 7;
    const n = Math.floor(key / 8);
    let value = 0;
    let body = at;
    if (wire === 0) value = read();
    else if (wire === 2) {
      const length = read();
      body = at;
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new Error(`a Perfetto trace has wire type ${wire}`);
    if (at > buf.length) throw new Error('a Perfetto trace field runs past its end: the file is cut short');
    yield { n, wire, start, body, end: at, value };
  }
}

/**
 * The trace's bytes: per block (case, tag, side) a track with the block's span, its runs (every measured value
 * as an argument), marks, the phases between them, each tap from touch-down to its first change and to settle,
 * and CPU over each run as a share of one core. `traces` are the Android input traces' bytes, appended.
 */
export function timelineTrace(
  e: Pick<Experiment, 'id' | 'device' | 'variants'>,
  all: readonly Run[],
  blocks: readonly Block[],
  traces: Uint8Array[],
) {
  let runs = all;
  const label = (role: string) => e.variants.find((v) => v.role === role)?.label ?? role;
  const w = new Writer();
  const first = Math.min(...runs.map((r) => r.window?.from ?? Number.POSITIVE_INFINITY));
  if (!traces.length && Number.isFinite(first)) w.clockSnapshot(first + (runs[0]?.offset ?? 0));
  // A run without a capture rides on the wall clock: only safe while the captures agree it never jumped. With
  // no capture appended, nothing maps CLOCK_MONOTONIC: every run is on the wall clock.
  if (!traces.length) runs = runs.map((r) => Object.assign({}, r, { clock: undefined }));
  const clocks = runs.flatMap((r) => (r.clock === undefined ? [] : [r.clock]));
  const jumped = clocks.length > 0 && Math.max(...clocks) - Math.min(...clocks) > WALL_JUMP_MS;
  const placed = jumped ? runs.filter((r) => r.clock !== undefined) : runs;
  const root = w.track(`doubletake ${e.id} · ${e.device.name}`);
  const keys = [...new Set(placed.map((r) => `${r.case}\u0000${r.block}\u0000${r.role}`))];
  for (const key of keys) {
    const [name = '', tag = '', role = ''] = key.split('\u0000');
    const mine = placed.filter((r) => `${r.case}\u0000${r.block}\u0000${r.role}` === key);
    // A block's runs share its device clock offset; one with a capture gives the block its monotonic placement.
    const anchor = mine.find((r) => r.clock !== undefined) ?? mine[0];
    const place = (r: Run | undefined) => {
      w.clock = r?.clock === undefined ? REALTIME : MONOTONIC;
      return (host: number) => host + (r?.offset ?? 0) + (r?.clock ?? 0);
    };
    const track = w.track(`${name} · ${tag} · ${label(role)}`, root);
    const block = blocks.find((b) => b.case === name && b.block === tag && b.role === role);
    if (block?.started !== undefined && block.ended !== undefined) {
      const at = place(anchor);
      w.slice(w.track('block', track), `${tag} ${label(role)}`, at(block.started), at(block.ended), block.others);
    }
    const runTrack = w.track('runs', track);
    const markTrack = w.track('marks', track);
    const phaseTrack = w.track('phases', track);
    const tapTrack = w.track('taps', track);
    const settleTrack = w.track('settle', track);
    const cpuTracks = new Map<string, number>();
    for (const r of mine) {
      const at = place(r);
      const { from, to } = r.window ?? { from: 0, to: 0 };
      w.slice(runTrack, `run ${r.run}${r.warmup ? ' (warm-up)' : ''}`, at(from), at(to), r.values);
      const marks = Object.entries(r.values)
        .filter(([m]) => m.startsWith('mark.'))
        .map(([m, v]) => [m.slice('mark.'.length), at(from + v)] as const)
        .toSorted((a, b) => a[1] - b[1]);
      for (const [m, t] of marks) w.instant(markTrack, m, t);
      for (let i = 1; i < marks.length; i++) {
        const [a, ta] = marks[i - 1] ?? ['', 0];
        const [b, tb] = marks[i] ?? ['', 0];
        w.slice(phaseTrack, `${a}→${b}`, ta, tb);
      }
      for (const [k, t] of (r.taps ?? []).entries()) {
        w.slice(tapTrack, `tap ${k + 1}`, at(t.at), at(t.at + t.first), { 'first change ms': t.first });
        if (t.settle !== undefined)
          w.slice(settleTrack, `tap ${k + 1} settles`, at(t.at), at(t.at + t.settle), { 'settle ms': t.settle });
      }
      for (const m of ['cpu.time', ...THREAD_CPU]) {
        const v = r.values[m];
        const span = m === 'cpu.time' ? r.window : r.threads;
        if (v === undefined || !span || span.to <= span.from) continue;
        const counter = cpuTracks.get(m) ?? w.track(`${m} (% of a core)`, track, true);
        cpuTracks.set(m, counter);
        w.counter(counter, at(span.from), (100 * v) / (span.to - span.from));
        w.counter(counter, at(span.to), 0);
      }
    }
  }
  let next = 0x10000;
  const ids = () => next++;
  return {
    trace: Buffer.concat([new Uint8Array(w.out), ...traces.map((t) => resequence(t, ids))]),
    unplaced: runs.length - placed.length,
  };
}

/** Reads an experiment folder's runs, blocks and kept traces, and builds its trace. */
export async function openExperiment(dir: string, e: Experiment) {
  const read = (file: string) => readFile(join(dir, file), 'utf8').catch(() => '');
  const runs = parseRuns(await read('runs.ndjson'));
  if (!runs.length)
    throw new Error(`${e.id} has no run with its window (experiments from before \`open\` do not record one)`);
  const blocks = lines(await read('blocks.ndjson')).map((b): Block => ({
    case: str(b.case),
    block: str(b.block),
    role: str(b.role),
    started: num(b.started),
    ended: num(b.ended),
    others: Object.fromEntries(
      Object.entries(b).flatMap(([k, v]) => {
        const n = num(v);
        return k.startsWith('others_') && n !== undefined ? [[k, n]] : [];
      }),
    ),
  }));
  const files = [...new Set(runs.flatMap((r) => (r.trace ? [r.trace] : [])))];
  const traces: Uint8Array[] = [];
  const missing: string[] = [];
  for (const f of files) {
    const t = await readFile(join(dir, f)).catch(() => undefined);
    if (t) traces.push(t);
    else missing.push(f);
  }
  // A run's monotonic placement holds only through its own capture: without it, the run is on the wall clock.
  const kept = runs.map((r) => (r.trace && !missing.includes(r.trace) ? r : Object.assign(r, { clock: undefined })));
  const { trace, unplaced } = timelineTrace(e, kept, blocks, traces);
  return { trace, runs: runs.length - unplaced, unplaced, traces: traces.length, missing };
}
