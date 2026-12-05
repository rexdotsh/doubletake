import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Experiment } from './store.ts';
import { perfPackets } from './open-perf.ts';
import { type TimedSample, simpleperfSamples } from './profile/native.ts';
import { bytes, double, int, ns, raw, text } from './proto.ts';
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
  /** Whether this run's own capture was found and appended (openExperiment); unset: it was. */
  captured?: boolean;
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
function resequence(trace: Uint8Array, ids: () => number, stats: Uint8Array[]): Uint8Array {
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
    const traceStats = [...raw(packet)].find((g) => g.n === 35 && g.wire === 2);
    // Each capture's buffers are numbered from 0: their stats are merged into one packet (mergeStats).
    if (traceStats) stats.push(new Uint8Array(rewrite(packet.subarray(traceStats.body, traceStats.end), [18], 1)));
    else out.push(...bytes(1, [...packet]));
  }
  return new Uint8Array(out);
}

/**
 * TraceStats fields that count one session's events: summed across captures. Others keep their largest value,
 * chunks_discarded (8) and patches_discarded (9) among them: those are the tracing service's totals since it started.
 */
const COUNTS = new Set([10, 12, 13, 14]);

/**
 * One TraceStats from several captures': their buffer_stats (1) one after another, each writer_stats (18) with
 * its buffer (4) shifted past the earlier captures' buffers, counts summed, total_buffers (7) recounted. Perfetto
 * numbers buffers from 0 in each TraceStats, so separate ones would overwrite each other's losses.
 */
export function mergeStats(captures: readonly Uint8Array[]): number[] {
  const out: number[] = [];
  const scalars = new Map<number, number>();
  let buffers = 0;
  let histogram = false;
  for (const stats of captures) {
    const fields = [...raw(stats)];
    for (const g of fields) {
      if (g.n === 1 && g.wire === 2) out.push(...stats.subarray(g.start, g.end));
      else if (g.n === 18 && g.wire === 2) {
        const writer = stats.subarray(g.body, g.end);
        const body: number[] = [];
        for (const w of raw(writer))
          body.push(...(w.n === 4 && w.wire === 0 ? int(4, w.value + buffers) : writer.subarray(w.start, w.end)));
        out.push(...bytes(18, body));
      } else if (g.n === 17) {
        if (!histogram) out.push(...stats.subarray(g.start, g.end));
      } else if (g.wire === 0 && g.n !== 7)
        scalars.set(
          g.n,
          COUNTS.has(g.n) ? (scalars.get(g.n) ?? 0) + g.value : Math.max(scalars.get(g.n) ?? 0, g.value),
        );
    }
    histogram ||= fields.some((g) => g.n === 17);
    buffers += fields.filter((g) => g.n === 1).length;
  }
  return [...out, ...int(7, buffers), ...[...scalars].flatMap(([n, v]) => int(n, v))];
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
  profiles: readonly Profiled[] = [],
) {
  let runs = all;
  const label = (role: string) => e.variants.find((v) => v.role === role)?.label ?? role;
  const w = new Writer();
  // Without a capture, the trace's own clock snapshot anchors it: at the first run, else at the first sample.
  const firstRun = Math.min(...runs.map((r) => r.window?.from ?? Number.POSITIVE_INFINITY));
  const first = Number.isFinite(firstRun)
    ? firstRun + (runs[0]?.offset ?? 0)
    : Math.min(...profiles.map((p) => p.samples[0]?.ms ?? Number.POSITIVE_INFINITY));
  if (!traces.length && Number.isFinite(first)) w.clockSnapshot(first);
  // A run without a capture rides on the wall clock: only safe while every recorded offset (captures kept or
  // not) agrees it never jumped. A run goes on CLOCK_MONOTONIC only through its own appended capture.
  const clocks = runs.flatMap((r) => (r.clock === undefined ? [] : [r.clock]));
  const jumped = clocks.length > 0 && Math.max(...clocks) - Math.min(...clocks) > WALL_JUMP_MS;
  runs = runs.map((r) => (traces.length && r.captured !== false ? r : Object.assign({}, r, { clock: undefined })));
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
  const stats: Uint8Array[] = [];
  const captures = traces.map((t) => resequence(t, ids, stats));
  const merged = stats.length ? [bytes(1, [...int(10, ids()), ...bytes(35, mergeStats(stats))])] : [];
  // Samples are on the wall clock: like runs without a capture, they stand only while it never jumped.
  const perf = jumped ? [] : profiles.map((p) => perfPackets(p.samples, p.pid, p.app, ids()));
  return {
    trace: Buffer.concat([
      new Uint8Array(w.out),
      ...captures,
      ...merged.map((m) => new Uint8Array(m)),
      ...perf.map((p) => new Uint8Array(p)),
    ]),
    unplaced: runs.length - placed.length,
    unplacedProfiles: jumped ? profiles.length : 0,
  };
}

/** Reads an experiment folder's runs, blocks and kept traces, and builds its trace. */
export async function openExperiment(dir: string, e: Pick<Experiment, 'id' | 'device' | 'variants'>) {
  const read = (file: string) => readFile(join(dir, file), 'utf8').catch(() => '');
  const runs = parseRuns(await read('runs.ndjson'));
  const { profiles, notes } = await readProfiles(dir, e.device.platform);
  if (!runs.length && !profiles.length)
    throw new Error(
      `${e.id} has no run with its window and no timed profile (experiments from before \`open\` record neither)`,
    );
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
  const kept = runs.map((r) => Object.assign(r, { captured: Boolean(r.trace && !missing.includes(r.trace)) }));
  const { trace, unplaced, unplacedProfiles } = timelineTrace(e, kept, blocks, traces, profiles);
  return {
    trace,
    runs: runs.length - unplaced,
    unplaced,
    traces: traces.length,
    missing,
    profiles: profiles.length - unplacedProfiles,
    notes: [
      ...notes,
      ...(unplacedProfiles
        ? [
            `${unplacedProfiles} profiled run${unplacedProfiles === 1 ? '' : 's'} left out: the device's wall clock moved between captures`,
          ]
        : []),
    ],
  };
}

/** A profiled run's simpleperf samples, from its `<raw>.txt` and the `<raw>.json` naming its process. */
type Profiled = { samples: TimedSample[]; pid: number; app: string };

/**
 * The --profile runs' native samples: Android simpleperf only (each sample has a time). iOS's `sample` gives a call
 * tree without times and JS profiles are not placed yet: said, never drawn at a made-up time.
 */
async function readProfiles(dir: string, platform: string): Promise<{ profiles: Profiled[]; notes: string[] }> {
  const root = join(dir, 'profiles');
  const cases = await readdir(root).catch((): string[] => []);
  const profiles: Profiled[] = [];
  let untimed = 0;
  let js = 0;
  for (const c of cases) {
    for (const f of await readdir(join(root, c)).catch((): string[] => [])) {
      if (/^p\d+-\w+-js\b/.test(f) && !f.endsWith('.json')) js++;
      if (!/^p\d+-\w+-native\.txt$/.test(f)) continue;
      const meta: unknown = JSON.parse(
        await readFile(join(root, c, f.replace(/\.txt$/, '.json')), 'utf8').catch(() => 'null'),
      );
      const pid = isRecord(meta) ? num(meta.pid) : undefined;
      // The launched process's samples only (`<raw>.timeline.txt`): `--app` samples the app's other processes too.
      const timeline = await readFile(join(root, c, f.replace(/\.txt$/, '.timeline.txt')), 'utf8').catch(() => '');
      if (platform !== 'android' || !isRecord(meta) || meta.clock !== 'realtime' || pid === undefined || !timeline) {
        untimed++;
        continue;
      }
      const samples = simpleperfSamples(timeline);
      if (samples.length) profiles.push({ samples, pid, app: str(meta.app) });
    }
  }
  const notes = [
    ...(untimed
      ? [
          `${untimed} native profile${untimed === 1 ? '' : 's'} without sample times (iOS sample, or recorded before open) not on the timeline`,
        ]
      : []),
    ...(js ? [`${js} JS profile file${js === 1 ? '' : 's'} not on the timeline yet`] : []),
  ];
  return { profiles, notes };
}
