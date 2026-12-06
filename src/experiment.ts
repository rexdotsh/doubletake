import { appendFile, mkdir } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import type { Bench, Case } from './bench.ts';
import { caseKind, ms as msOf, pct } from './bench.ts';
import type { Device } from './device.ts';
import { Refusal } from './device.ts';
import { isCount, metricInfo } from './metrics.ts';
import { openProbe } from './adapter.ts';
import { PROBE_METRICS, type ProbeDetail, typical } from './probe.ts';
import {
  coresBetween,
  ignoringBackground,
  type Others,
  setSteady,
  snapshot,
  steadyBetween,
  watchOthers,
} from './host.ts';
import { type ProfileSettings, profileCase } from './profile/session.ts';
import { INTERACTION_METRICS } from './interaction.ts';
import { RecorderStuck, type RunResult, filmed, runOnce } from './run.ts';
import { type Comparison, LOOKS, MIN_PAIRS, POCOCK_LEVEL, compare, median } from './stats.ts';
import { type Experiment, type Series, type Variant, lockDevice, saveExperiment } from './store.ts';
import { spawn } from 'node:child_process';
import { sleep } from './sh.ts';
import { type Clip, sideBySide } from './video.ts';
import { get } from './util.ts';

export type BenchOptions = {
  device: Device;
  bench: Bench;
  file: string;
  cases: string[];
  base: Variant;
  head: Variant;
  /** A fixed number of pairs (one look at 95%), or the planned looks. */
  pairs: number | 'auto';
  runs?: number;
  warmup: number;
  dir: string;
  experiment: Experiment;
  log: (line: string) => void;
  /** Film one extra block per side of this case after the pairs and put them side by side. */
  video?: string;
  /** How long the experiment may wait for a quiet host in all, and how long it has. */
  queue: { budgetMs: number; waitedMs: number };
  /** `--profile`: profiled blocks after each case's pairs (with `pairs: 0`, instead of them). */
  profile?: ProfileSettings;
  /** `--why auto`: profiled blocks after the pairs for the cases whose primary decided a direction. */
  autoProfile?: ProfileSettings;
  /** `--deadline`: when (epoch ms) the experiment must be done; no pair, case, profile or film starts past it. */
  deadline?: number;
  /** A pair's typical length so far (ms), for the deadline. */
  pairMs?: number;
  /** Pause time already added back to the deadline (DOUBLETAKE_PAUSE_CREDIT). */
  credited?: number;
  /** Set when the host's lock queue asked the bench to stop (`DOUBLETAKE_BETWEEN_PAIRS` exit 3): nothing more starts. */
  stoppedBy?: string;
};

/** A case cut short (deadline or the host's lock queue) before it had pairs to compare: the bench isn't complete. */
class Incomplete extends Error {}

/** The deadline passed while a block waited for a quiet host: the block doesn't start, the pairs done stand. */
class Cut extends Error {}

/** Whether work expected to take `ms` more would end past the deadline. */
const wouldOverrun = (o: Pick<BenchOptions, 'deadline'>, ms: number) =>
  o.deadline !== undefined && Date.now() + ms > o.deadline;

function caseOf(bench: Bench, name: string): Case {
  const c = bench.cases[name];
  if (!c) throw new Error(`no case ${name}`);
  return c;
}

/** A block's median per metric; `varying` names counts whose runs disagreed (never compared exactly). */
type Block = {
  values: Record<string, number>;
  refused: Record<string, string>;
  varying: Set<string>;
  /** The app probe's detail of each measured run. */
  probes: ProbeDetail[];
};

const DEFAULT_BOUND = 0.02;

/** Refusals that end one case and let the experiment go on with the next. */
const CASE_REFUSALS = new Set(['Background', 'PrimaryRefused', 'NoIdleScreen', 'NoLaunchOrigin']);

async function install(o: Pick<BenchOptions, 'device'>, v: Variant): Promise<void> {
  if (v.artifact) await o.device.install(v.artifact);
  else if (!(await o.device.isInstalled(v.appId))) throw new Error(`${v.appId} is not installed on ${o.device.name}`);
}

/** Before each block (after its install): the ART state the experiment declared, and what the side read after. */
async function compile(o: Pick<BenchOptions, 'device' | 'experiment'>, v: Variant): Promise<void> {
  const plan = o.experiment.plan.compile;
  if (!plan || !o.device.compile) return;
  const read = await o.device.compile(v.appId, plan.mode);
  const seen = (plan.read[v.role] ??= []);
  if (!seen.includes(read)) seen.push(read);
}

/** Sides whose code ran in different ART states: a real difference between the builds, or drift, but never hidden. */
export function compileWarnings(plan: Experiment['plan']): string[] {
  const read = plan.compile?.read;
  if (!read) return [];
  const sides = Object.entries(read).map(([role, states]) => `${role} ${states.join(' then ')}`);
  const all = new Set(Object.values(read).flat());
  return all.size > 1
    ? [
        `the sides read different ART states after compiling ${plan.compile?.mode} (${sides.join(', ')}): speed-profile compiles only what profiles ART has at that moment (none reads verify; a baseline profile the app installs at run time is not used yet), and the comparison includes that`,
      ]
    : [];
}

const busyWith = (top: Others['top']) =>
  top.map((t) => `${t.name} ${t.cores.toFixed(1)}`).join(', ') || 'nothing that stayed between samples';

/** Other processes using more than this share of the host's cores compete with the app for CPU. */
const BUSY_SHARE = 0.5;

/**
 * The cores other processes may use before a block waits or is refused: half the host's, or `DOUBLETAKE_BUSY_LIMIT`
 * (cores) where A/A runs showed a larger host stays clean with more beside it.
 */
export const limit = () => {
  const set = Number(process.env.DOUBLETAKE_BUSY_LIMIT);
  return Number.isFinite(set) && set > 0 ? Math.min(set, cpus().length) : cpus().length * BUSY_SHARE;
};

/**
 * `DOUBLETAKE_BUSY_BASELINE=<cores>`: other programs' steady load at the experiment's start (idle emulators, system
 * services) doesn't count; a block waits or is refused only when load above that baseline passes <cores>, or the
 * total passes 90% of the host's cores. Unset: the plain busy limit on the total.
 */
export const baselineLimit = (): number | undefined => {
  const set = Number(process.env.DOUBLETAKE_BUSY_BASELINE);
  return Number.isFinite(set) && set > 0 ? set : undefined;
};
const hardCap = () => cpus().length * 0.9;

/**
 * Why other load over a stretch is too much for a timed block, or undefined: the plain busy limit on its busiest 5 s,
 * or with a steady baseline, load above it past DOUBLETAKE_BUSY_BASELINE or everything past 90% of the cores.
 */
export function tooBusy(others: Others): string | undefined {
  const delta = baselineLimit();
  if (delta === undefined || others.busiestExcess === undefined)
    return others.busiest > limit()
      ? `${others.busiest.toFixed(1)} of ${cpus().length} cores (limit ${limit()}; ${busyWith(others.busiestTop)})`
      : undefined;
  if ((others.busiestAll ?? others.busiest) > hardCap())
    return `${(others.busiestAll ?? others.busiest).toFixed(1)} of ${cpus().length} cores (cap ${hardCap().toFixed(1)}; ${busyWith(others.busiestTop)})`;
  return others.busiestExcess > delta
    ? `${others.busiestExcess.toFixed(1)} cores above the steady load (limit ${delta}; ${busyWith(others.excessTop ?? [])})`
    : undefined;
}

/** Other processes' load over the next 5 s, as a block counts it (`watchOthers`). */
async function sample(o: Pick<BenchOptions, 'device'>): Promise<Others> {
  const watch = watchOthers(isDevice(o));
  await sleep(5000);
  return watch.stop();
}

const isDevice = (o: Pick<BenchOptions, 'device'>) => (command: string, pid: number) =>
  o.device.isHostProcess(command, pid);

/**
 * Waits until other processes use under half the host's cores over 5 s. All waits of one experiment share one
 * budget (`--queue`, 30 minutes by default); past it, the experiment is refused with what was measured.
 */
async function quiet(o: BenchOptions): Promise<void> {
  const started = Date.now();
  let said = false;
  for (;;) {
    if (o.deadline !== undefined && Date.now() >= o.deadline) throw new Cut();
    const busyNow = tooBusy(await sample(o));
    const waited = Date.now() - started;
    if (!busyNow) {
      o.queue.waitedMs += waited;
      if (o.deadline !== undefined && Date.now() >= o.deadline) throw new Cut();
      return;
    }
    if (o.deadline !== undefined && Date.now() >= o.deadline) {
      o.queue.waitedMs += waited;
      throw new Cut();
    }
    if (o.queue.waitedMs + waited > o.queue.budgetMs) {
      // Spent: the next case refuses at its first busy sample instead of waiting the budget again.
      o.queue.waitedMs += waited;
      throw new Refusal(
        'Background',
        `other processes still used ${busyNow} after ${Math.round(o.queue.waitedMs / 60_000)} min of waiting: run where nothing else runs, or wrap the bench in the host's lock; the runs so far are in runs.ndjson`,
      );
    }
    if (!said) o.log(`waiting for the host to go quiet: other processes use ${busyNow}`);
    said = true;
    await sleep(Math.max(0, Math.min(10_000, (o.deadline ?? Number.POSITIVE_INFINITY) - Date.now())));
  }
}

/** A pause between pairs at least this long (the host ran other work) re-warms both sides before the next pair. */
const REWARM_MS = 10_000;

/** How long `DOUBLETAKE_BETWEEN_PAIRS` may block (a long native build included) before the bench ends. */
const BETWEEN_MAX_MS = 2 * 60 * 60_000;

/**
 * `DOUBLETAKE_BETWEEN_PAIRS`: a shell command run on the bench's host between pairs, between cases and before the
 * profiles and film, never inside a pair, such as a lock queue's yield that lets queued builds run. Its output is
 * logged as it comes. Returns how long it took; a nonzero exit, or blocking past 2 hours (its process group is
 * killed), ends the bench.
 */
/** `betweenPairs` when the command exited 3: stop the bench here, keeping the verdict from the pairs done. */
export const STOP = -1;

export function betweenPairs(log: (line: string) => void, maxMs = BETWEEN_MAX_MS, stopAtMax = false): Promise<number> {
  const cmd = process.env.DOUBLETAKE_BETWEEN_PAIRS;
  if (!cmd) return Promise.resolve(0);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let last = '';
    const lines = (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) if (line.trim()) log((last = line.trim()));
    };
    child.stdout.on('data', lines);
    child.stderr.on('data', lines);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-(child.pid ?? 0), 'SIGKILL');
      } catch {
        // already gone
      }
    }, maxMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`DOUBLETAKE_BETWEEN_PAIRS: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late && stopAtMax) resolve(STOP);
      else if (late)
        reject(new Error(`DOUBLETAKE_BETWEEN_PAIRS still blocked after ${Math.round(maxMs / 60_000)} min`));
      else if (code === 3) resolve(STOP);
      else if (code !== 0) reject(new Error(`DOUBLETAKE_BETWEEN_PAIRS exited ${code}${last ? `: ${last}` : ''}`));
      else resolve(Date.now() - started);
    });
  });
}

/**
 * Which side goes first in each pair: pairs after a pause and the other pairs alternate base-first and head-first
 * each on their own, so both kinds are balanced whatever the pauses' cadence, and a lingering effect of the
 * paused-for work lands on both sides alike.
 */
export function pairOrder(): (afterPause: boolean) => boolean {
  const next = { resumed: true, ordinary: true };
  return (afterPause) => {
    const kind = afterPause ? 'resumed' : 'ordinary';
    const baseFirst = next[kind];
    next[kind] = !baseFirst;
    return baseFirst;
  };
}

/** A pause between pairs: recorded in the experiment at once, so a case refused after it still shows it. */
/**
 * The host's pause, bounded by the deadline: one that runs into it stops the bench (STOP, the verdict so far kept)
 * instead of failing it, as does the host asking (exit 3).
 */
async function hostPause(o: BenchOptions): Promise<number> {
  const left = o.deadline === undefined ? BETWEEN_MAX_MS : o.deadline - Date.now();
  if (left <= 0) {
    o.stoppedBy ??= 'deadline';
    return STOP;
  }
  // A pause may also use the credit left (DOUBLETAKE_PAUSE_CREDIT): it's given back once the pause ends.
  const room = left + creditLeft(o);
  const started = Date.now();
  const ms = await betweenPairs(o.log, Math.min(BETWEEN_MAX_MS, room), room < BETWEEN_MAX_MS);
  credit(o, ms === STOP ? Date.now() - started : ms);
  if (ms === STOP) o.stoppedBy ??= wouldOverrun(o, 0) ? 'deadline' : "the host's lock queue stopped the bench";
  return ms;
}

const creditLeft = (o: Pick<BenchOptions, 'credited'>) => {
  const budget = process.env.DOUBLETAKE_PAUSE_CREDIT;
  return budget ? Math.max(0, msOf(budget) - (o.credited ?? 0)) : 0;
};

/**
 * DOUBLETAKE_PAUSE_CREDIT=<duration>: time the bench spent paused for the host's other work (a lock queue's builds,
 * a wait for its slot) moves the deadline out, up to this much in all, so pauses don't eat the bench's own time.
 * The caller's outer timeout must leave that room.
 */
export function credit(o: Pick<BenchOptions, 'deadline' | 'credited'>, ms: number): void {
  if (o.deadline === undefined || ms <= 0) return;
  const add = Math.min(ms, creditLeft(o));
  o.credited = (o.credited ?? 0) + add;
  o.deadline += add;
}

async function paused(o: BenchOptions, name: string, before: number): Promise<number> {
  const ms = await hostPause(o);
  if (ms >= REWARM_MS) {
    (o.experiment.pauses ??= []).push({ case: name, before_pair: before, s: Math.round(ms / 1000) });
    await saveExperiment(o.dir, o.experiment);
  }
  return ms;
}

/**
 * The steady baseline (DOUBLETAKE_BUSY_BASELINE): once the host is quiet by the plain limit, 10 s of the steady
 * background processes' load (emulators, macOS services), by pid; the sample itself must pass the plain limit too.
 * Blocks then count those processes only above their own baseline, and everything else whole.
 */
async function measureSteady(o: BenchOptions): Promise<void> {
  for (;;) {
    await quiet(o);
    if (o.deadline !== undefined && Date.now() >= o.deadline) throw new Cut();
    const before = await snapshot(isDevice(o));
    await sleep(10_000);
    const after = await snapshot(isDevice(o));
    const cores = coresBetween(before, after);
    if (cores > limit()) {
      // Something started meanwhile: wait for quiet again, on the same --queue budget as any busy wait.
      o.queue.waitedMs += after.at - before.at;
      if (o.deadline !== undefined && Date.now() >= o.deadline) throw new Cut();
      if (o.queue.waitedMs > o.queue.budgetMs)
        throw new Refusal(
          'Background',
          `the steady baseline never measured under the busy limit (${cores.toFixed(1)} of ${cpus().length} cores) within --queue`,
        );
      continue;
    }
    const load = steadyBetween(before, after);
    setSteady(load);
    const credited = [...load.values()].reduce((sum, c) => sum + c.cores, 0);
    o.experiment.steady_load = { cores: round2(credited), total: round2(cores), limit: baselineLimit() ?? 0 };
    o.log(
      `steady load: ${credited.toFixed(1)} of ${cores.toFixed(1)} cores from emulators and system services; blocks count only load above it (limit ${baselineLimit()})`,
    );
    return;
  }
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Runs `measure` while sampling other processes' CPU, and appends what they used to `blocks.ndjson`, also when
 * the block fails.
 */
async function watched<T>(o: Pick<BenchOptions, 'device' | 'dir'>, at: object, measure: () => Promise<T>) {
  const watch = watchOthers(isDevice(o));
  const started = Date.now();
  const save = (others: Others, failed: boolean) =>
    appendFile(
      join(o.dir, 'blocks.ndjson'),
      `${JSON.stringify({ ...at, started, ended: Date.now(), ...(failed && { failed }), others_mean_cores: round2(others.mean), others_busiest_5s_cores: round2(others.busiest), others_top: others.top.map((t) => ({ name: t.name, cores: round2(t.cores) })), others_busiest_top: others.busiestTop.map((t) => ({ name: t.name, cores: round2(t.cores) })), cores: cpus().length, busy_limit: limit(), ...(others.busiestExcess !== undefined && { others_busiest_excess_cores: round2(others.busiestExcess), busy_baseline_limit: baselineLimit() }), ...(ignoringBackground() && { ignore_background: true }) })}\n`,
    );
  const result = await measure().catch(async (error: unknown) => {
    await watch
      .stop()
      .then((others) => save(others, true))
      .catch(() => undefined);
    throw error;
  });
  const others = await watch.stop();
  await save(others, false);
  return { result, others };
}

/**
 * A block on a quiet host. Other work is sampled once a second through the block; when any 5-second stretch
 * used more than half the cores, the experiment is refused: a rerun of one side would give it launches its
 * pair-mate never had. Processes that start and end between two samples are not seen.
 */
async function block(o: BenchOptions, name: string, c: Case, v: Variant, tag: string): Promise<Block> {
  // Installing and compiling are outside the watched window: the device's host services do that work.
  if (o.base.appId === o.head.appId) await install(o, v);
  await compile(o, v);
  await quiet(o);
  const { result, others } = await watched(o, { case: name, block: tag, role: v.role }, () =>
    measureBlock(o, name, c, v, tag),
  );
  const busy = tooBusy(others);
  if (busy)
    throw new Refusal(
      'Background',
      `${name} ${tag} ${v.role}: other processes used ${busy} for 5 s during the block (over the block: ${busyWith(others.top)}): something else is using the machine`,
    );
  return result;
}

/** One fresh block: the variant's app, `warmup` discarded runs, then `runs` measured ones (median per metric). */
async function measureBlock(o: BenchOptions, name: string, c: Case, v: Variant, tag: string): Promise<Block> {
  const tap = await o.device.logs(v.appId);
  const offset = await o.device.clockOffset();
  const probed = [c.primary, ...(c.metrics ?? [])].some((m) => PROBE_METRICS.includes(m));
  const probe = probed && o.bench.probe ? openProbe(o.bench.probe, o.device, v.appId) : undefined;
  const runs: RunResult[] = [];
  try {
    const total = o.warmup + (c.runs ?? o.runs ?? o.bench.runs ?? 3);
    for (let i = 0; i < total; i++) {
      // A check films every case under one tag: the case's place in the run keeps their videos apart.
      const clip = tag === 'check' ? `${tag}-${o.cases.indexOf(name)}-${name.replace(/[^\w-]+/g, '_')}` : tag;
      const video = filmed(c, o.device) ? join(o.dir, 'video', `${clip}-${v.role}-${i}.mp4`) : undefined;
      if (video) await mkdir(dirname(video), { recursive: true });
      const traced =
        [c.primary, ...(c.metrics ?? [])].some((m) => INTERACTION_METRICS.includes(m)) &&
        o.device.traceInput !== undefined;
      // Relative to the experiment, so it still resolves after --host copies the experiment back.
      const kept = traced
        ? join('traces', `${o.cases.indexOf(name)}-${name.replace(/[^\w-]+/g, '_')}-${tag}-${v.role}-${i}.pftrace`)
        : undefined;
      const trace = kept && join(o.dir, kept);
      if (trace) await mkdir(dirname(trace), { recursive: true });
      const result = await runOnce({
        device: o.device,
        appId: v.appId,
        bench: o.bench,
        case: c,
        tap,
        offset,
        dir: dirname(o.file),
        video,
        trace,
        probe,
      });
      await appendFile(
        join(o.dir, 'runs.ndjson'),
        `${JSON.stringify({ case: name, kind: caseKind(c), block: tag, role: v.role, run: i, warmup: i < o.warmup, ...result, ...(kept && { trace: kept }) })}\n`,
      );
      if (i >= o.warmup) runs.push(result);
    }
  } finally {
    await probe?.stop();
    await tap.stop();
    await o.device.terminate(v.appId);
  }
  const values: Record<string, number> = {};
  const varying = new Set<string>();
  const refused: Record<string, string> = {};
  const names = new Set(runs.flatMap((r) => [...Object.keys(r.values), ...Object.keys(r.refused)]));
  for (const metric of names) {
    const got = runs.map((r) => r.values[metric]).filter((x): x is number => x !== undefined);
    if (new Set(got).size > 1) varying.add(metric);
    if (got.length === runs.length) values[metric] = median(got);
    else
      refused[metric] =
        runs.map((r) => r.refused[metric]).find(Boolean) ??
        `missing in ${runs.length - got.length} of ${runs.length} runs`;
  }
  return { values, refused, varying, probes: runs.flatMap((r) => (r.probe ? [r.probe] : [])) };
}

function comparisonOf(
  metric: string,
  pairs: [Block, Block][],
  level: number,
  bound: number,
  floor?: number,
): Comparison | null {
  const info = metricInfo(metric);
  if (!info) return null;
  const usable = pairs.filter(([b, h]) => b.values[metric] !== undefined && h.values[metric] !== undefined);
  if (usable.length < 2) return null;
  return compare(
    usable.map(([b]) => b.values[metric] ?? Number.NaN),
    usable.map(([, h]) => h.values[metric] ?? Number.NaN),
    {
      metric,
      better: info.better,
      ratio: !isCount(metric),
      count: isCount(metric) && usable.every(([b, h]) => !b.varying.has(metric) && !h.varying.has(metric)),
      level,
      bound,
      floor,
    },
  );
}

function isLook(n: number, o: BenchOptions): boolean {
  return o.pairs === 'auto' ? (LOOKS as readonly number[]).includes(n) : n === o.pairs;
}

/** Runs one case as a series: a discarded block per side, then alternating pairs until a look decides. */
async function series(o: BenchOptions, name: string): Promise<Series> {
  const c = caseOf(o.bench, name);
  const bound = c.bound ? pct(c.bound) : DEFAULT_BOUND;
  const floor = c.floor ? pct(c.floor) : undefined;
  const maxPairs = o.pairs === 'auto' ? get(LOOKS, LOOKS.length - 1) : o.pairs;
  const level = o.pairs === 'auto' ? POCOCK_LEVEL : 0.95;
  const pairs: [Block, Block][] = [];
  const started = Date.now();
  let stopped = `${maxPairs} pairs`;
  let primary: Comparison | null = null;

  o.log(`${name}: warm-up blocks (discarded)`);
  const warmStarted = Date.now();
  try {
    await block(o, name, c, o.base, 'warm');
    await block(o, name, c, o.head, 'warm');
  } catch (error) {
    if (!(error instanceof Cut)) throw error;
    o.stoppedBy ??= 'deadline';
    throw new Incomplete(`${name}: the deadline passed while waiting for a quiet host`);
  }
  const warmMs = Date.now() - warmStarted; // a pair's length until one is measured
  const nextBaseFirst = pairOrder();
  // This case's own pair length: the next pair (and after a pause its two re-warm blocks, about one more) must end
  // before the deadline. Stopped early, the verdict comes from every completed pair.
  const lengths: number[] = [];
  let cut = false;
  const atDeadline = (pairsNeeded: number) => {
    if (!wouldOverrun(o, (lengths.length ? median(lengths) : warmMs) * pairsNeeded)) return false;
    stopped = `deadline at ${pairs.length} pairs`;
    o.stoppedBy ??= 'deadline';
    o.log(`${name}: the next pair would end past the deadline; the verdict comes from ${pairs.length} pairs`);
    cut = true;
    return true;
  };

  for (let i = 0; i < maxPairs; i++) {
    if (atDeadline(1)) break;
    const between = i > 0 ? await paused(o, name, i + 1) : 0;
    if (between === STOP) {
      stopped = `${o.stoppedBy === 'deadline' ? 'deadline' : "stopped by the host's lock queue"} at ${pairs.length} pairs`;
      cut = true;
      break;
    }
    const pause = between >= REWARM_MS;
    if (between > 0 && atDeadline(pause ? 2 : 1)) break;
    const baseFirst = nextBaseFirst(pause);
    const order = baseFirst ? [o.base, o.head] : [o.head, o.base];
    const pairStarted = Date.now();
    let first: Block;
    let second: Block;
    try {
      if (pause) {
        // Other work ran on the host: both sides start the next pair from the same fresh state again, in its order.
        o.log(`${name}: paused before pair ${i + 1}; warm-up blocks again (discarded)`);
        await block(o, name, c, get(order, 0), `warm${i}`);
        await block(o, name, c, get(order, 1), `warm${i}`);
      }
      first = await block(o, name, c, get(order, 0), `p${i}`);
      second = await block(o, name, c, get(order, 1), `p${i}`);
    } catch (error) {
      if (!(error instanceof Cut)) throw error;
      // The deadline passed waiting for a quiet host: this pair never started its second half; the done ones stand.
      stopped = `deadline at ${pairs.length} pairs`;
      o.stoppedBy ??= 'deadline';
      cut = true;
      break;
    }
    lengths.push(Date.now() - pairStarted);
    o.pairMs = median(lengths);
    const pair: [Block, Block] = baseFirst ? [first, second] : [second, first];
    pairs.push(pair);
    const refusal = pair[0].refused[c.primary] ?? pair[1].refused[c.primary];
    if (refusal) throw new Refusal('PrimaryRefused', `${name}: ${c.primary} refused: ${refusal}`);
    const b = pair[0].values[c.primary];
    const h = pair[1].values[c.primary];
    o.log(
      `${name}: pair ${i + 1}  base ${fmt(b)}  head ${fmt(h)}  ${b && h ? `${h >= b ? '+' : ''}${(((h - b) / b) * 100).toFixed(1)}%` : ''}`,
    );
    if (!isLook(pairs.length, o)) continue;
    primary = comparisonOf(c.primary, pairs, level, bound, floor);
    if (!primary) continue;
    if (primary.decided) {
      stopped = `decided at ${pairs.length} pairs`;
      break;
    }
    if (
      o.pairs === 'auto' &&
      pairs.length >= 12 &&
      (primary.needed_pairs === null || primary.needed_pairs > maxPairs)
    ) {
      stopped = `underpowered at ${pairs.length} pairs`;
      break;
    }
  }
  // Cut short: the estimate, interval and needed pairs from all completed pairs, but no verdict. The clock depends
  // on the measured times (slow runs use it up), so an unplanned stop could pick a lucky prefix.
  if (cut) primary = comparisonOf(c.primary, pairs, level, bound, floor);
  if (cut && primary) {
    primary.verdict_kind = 'unclear';
    primary.decided = false;
    stopped += ': estimate only (not a planned look)';
  }
  if (cut && !primary) throw new Incomplete(`${name}: ${stopped}, too few pairs for a verdict`);
  primary ??= comparisonOf(c.primary, pairs, level, bound, floor);
  if (!primary) throw new Refusal('PrimaryRefused', `${name}: no values for ${c.primary}`);

  const declared = new Set(c.metrics ?? []);
  const others = [...new Set(pairs.flatMap(([b, h]) => [...Object.keys(b.values), ...Object.keys(h.values)]))].filter(
    (m) => m !== c.primary,
  );
  // Declared secondaries are tested at a Bonferroni level (95% overall across them), so their direction and
  // equivalence claims are both corrected; the rest are descriptive intervals at 95%.
  const tests = Math.max(1, others.filter((m) => declared.has(m)).length);
  const secondaries = others
    .map((m) => comparisonOf(m, pairs, declared.has(m) ? 1 - 0.05 / tests : 0.95, bound, floor))
    .filter((x): x is Comparison => x !== null);
  for (const s of secondaries) {
    if (cut) {
      // Cut short: estimates only, exact counts included.
      s.verdict_kind = 'untested';
      s.decided = false;
      continue;
    }
    if (s.exact) continue;
    if (!declared.has(s.metric) || !primary.decided) {
      s.verdict_kind = 'untested';
      s.decided = false;
    }
  }
  const refused: Record<string, string> = {};
  for (const [b, h] of pairs) for (const [m, why] of Object.entries({ ...b.refused, ...h.refused })) refused[m] ??= why;
  return {
    case: name,
    primary,
    secondaries,
    refused,
    declared: [c.primary, ...(c.metrics ?? [])],
    ...probeOf(pairs),
    pairs: pairs.length,
    stopped:
      cut || primary.decided
        ? stopped
        : pairs.length < MIN_PAIRS
          ? `${pairs.length} pairs: fewer than ${MIN_PAIRS} never decide`
          : stopped,
    minutes: (Date.now() - started) / 60_000,
  };
}

/** Each side's typical probe detail, when the case read the app's probe. */
function probeOf(pairs: [Block, Block][]): { probe?: { base?: ProbeDetail; head?: ProbeDetail } } {
  const base = typical(pairs.flatMap(([b]) => b.probes));
  const head = typical(pairs.flatMap(([, h]) => h.probes));
  return base || head ? { probe: { base, head } } : {};
}

function fmt(v: number | undefined): string {
  return v === undefined ? '—' : v >= 100 ? v.toFixed(0) : v.toFixed(1);
}

/** The optional film after the pairs: a refusal (no launch origin, say) is a warning, never the bench's result lost. */
export async function filmOrWarn(
  o: Pick<BenchOptions, 'log'> & { experiment: Pick<Experiment, 'warnings'> },
  name: string,
  shoot: () => Promise<string>,
): Promise<string | undefined> {
  try {
    return await shoot();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    o.log(`${name}: not filmed (${error.validator}): ${error.message}`);
    o.experiment.warnings.push(`${name}: not filmed (${error.validator}): ${error.message}`);
    return undefined;
  }
}

/** One filmed block per side, never timed: a warm run, then one recorded run, put side by side. */
async function film(o: BenchOptions, name: string): Promise<string> {
  const c = caseOf(o.bench, name);
  const clips: Clip[] = [];
  for (const v of [o.base, o.head]) {
    if (o.base.appId === o.head.appId) await install(o, v);
    await compile(o, v);
    const tap = await o.device.logs(v.appId);
    try {
      const offset = await o.device.clockOffset();
      const ctx = { device: o.device, appId: v.appId, bench: o.bench, case: c, tap, offset, dir: dirname(o.file) };
      await runOnce(ctx);
      await mkdir(join(o.dir, 'video'), { recursive: true });
      const result = await runOnce({ ...ctx, video: join(o.dir, 'video', `film-${v.role}.mp4`) });
      if (!result.video) throw new Error(`${name}: the filmed run gave no video`);
      if (result.video.unusable)
        throw new Error(`${name}: the filmed run's video is unusable (${result.video.unusable})`);
      clips.push({
        file: result.video.file,
        label: v.label,
        start: Math.max(0, result.video.first - 0.1),
        seconds: result.video.seconds,
      });
    } finally {
      await tap.stop();
      await o.device.terminate(v.appId);
    }
  }
  const [left, right] = clips;
  if (!left || !right) throw new Error('filming needs both sides');
  await sideBySide(left, right, join(o.dir, 'side-by-side.mp4'));
  return 'side-by-side.mp4';
}

export async function runBench(o: BenchOptions): Promise<Experiment> {
  const release = await lockDevice(o.device.id);
  try {
    return await benchLocked(o);
  } finally {
    await release();
  }
}

async function benchLocked(o: BenchOptions): Promise<Experiment> {
  if (o.base.appId === o.head.appId && (!o.base.artifact || !o.head.artifact))
    throw new Error(
      `base and head are both ${o.base.appId}: installing one replaces the other, so pass both as build files (or give them different bundle ids)`,
    );
  await saveExperiment(o.dir, o.experiment);
  await o.device.prepare();
  if (o.base.appId !== o.head.appId) await Promise.all([install(o, o.base), install(o, o.head)].map((p) => p));
  setSteady(undefined); // a baseline belongs to one bench
  if (baselineLimit() !== undefined) {
    try {
      await measureSteady(o);
    } catch (error) {
      if (!(error instanceof Cut)) throw error;
      o.stoppedBy ??= 'deadline'; // every case is listed incomplete below
    }
  }
  for (const name of o.pairs === 0 && o.profile ? [] : o.cases) {
    // Between cases: the host may pause the bench for its builds (the warm-up blocks follow), or stop it.
    if (wouldOverrun(o, 0)) o.stoppedBy ??= 'deadline';
    if (o.cases.indexOf(name) > 0 && !o.stoppedBy) await paused(o, name, 1);
    if (o.stoppedBy) {
      const reason = o.stoppedBy;
      (o.experiment.incomplete ??= []).push({ case: name, reason: `not run: ${reason}` });
      o.log(`${name}: not run (${reason})`);
      continue;
    }
    try {
      o.experiment.series.push(await series(o, name));
    } catch (error) {
      if (error instanceof Incomplete) {
        (o.experiment.incomplete ??= []).push({ case: name, reason: error.message });
        await saveExperiment(o.dir, o.experiment);
        continue;
      }
      // A busy host or a refused primary costs this case, not the ones after it: they get their own blocks and
      // guard. Other refusals (a missing marker, a broken recording) end the experiment, as any failure does.
      if (!(error instanceof Refusal) || !CASE_REFUSALS.has(error.validator)) throw error;
      o.log(`${name}: refused (${error.validator}): ${error.message}`);
      (o.experiment.refused_cases ??= []).push({ case: name, validator: error.validator, message: error.message });
    }
    await saveExperiment(o.dir, o.experiment);
  }
  const prepare = async (v: Variant) => {
    if (o.base.appId === o.head.appId) await install(o, v);
    await compile(o, v);
    await quiet(o);
  };
  // Profiles and the film are extras: none starts if it would end past the deadline (a profiled pair takes about
  // a timed pair).
  // After a cut (deadline, the lock queue) nothing more starts; otherwise extras need room by the last pair length.
  const room = (pairs: number) => !o.stoppedBy && !wouldOverrun(o, (o.pairMs ?? 0) * pairs);
  const why = () => o.stoppedBy ?? 'deadline';
  // Before each extra the host may pause the bench (its builds) or stop it; the room is checked after that pause.
  const goOn = async (pairs: number) => !o.stoppedBy && (await hostPause(o)) !== STOP && room(pairs);
  const profilePairs = (o.profile ?? o.autoProfile)?.pairs ?? 0;
  let profile = o.profile;
  if (
    profile &&
    o.cases.some((c) => !o.experiment.refused_cases?.some((r) => r.case === c)) &&
    !(await goOn(profilePairs * o.cases.length))
  ) {
    o.log(`profiles: skipped (${why()})`);
    o.experiment.warnings.push(`${why()}: profiles skipped`);
    profile = undefined;
  }
  const extra = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      if (!(error instanceof Cut)) throw error;
      o.stoppedBy ??= 'deadline';
      o.experiment.warnings.push(`deadline: ${what} cut short`);
    }
  };
  await extra('profiles', () => profiles({ ...o, profile }, [o.base, o.head], prepare));
  const directed = o.experiment.series.filter(
    (s) => s.primary.verdict_kind === 'better' || s.primary.verdict_kind === 'worse',
  );
  if (o.autoProfile && directed.length && !(await goOn(profilePairs * directed.length))) {
    o.log(`why: skipped (${why()}); \`--profile --pairs 0\` profiles in a run of its own`);
    o.experiment.warnings.push(`${why()}: why profiles skipped`);
  } else if (o.autoProfile && directed.length) {
    o.log(`why: profiling ${directed.map((s) => s.case).join(', ')} (its primary moved; --why off skips this)`);
    try {
      await extra('why profiles', () =>
        profiles({ ...o, profile: o.autoProfile, cases: directed.map((s) => s.case) }, [o.base, o.head], prepare),
      );
    } catch (error) {
      // Profiles explain a verdict; failing to record them never costs the verdict.
      const reason = `auto-profile failed: ${error instanceof Error ? error.message : String(error)}`;
      o.log(`why: ${reason}`);
      for (const s of directed)
        if (!o.experiment.profiles?.some((p) => p.case === s.case))
          (o.experiment.profile_refusals ??= []).push({ case: s.case, reason });
    }
  }
  o.experiment.warnings.push(...compileWarnings(o.experiment.plan));
  o.experiment.decided =
    !o.experiment.refused_cases?.length &&
    !o.experiment.incomplete?.length &&
    o.experiment.series.every((s) => s.primary.decided);
  if (o.video && o.experiment.refused_cases?.some((r) => r.case === o.video))
    o.log(`${o.video}: refused, so not filmed`);
  else if (o.video && !(await goOn(1))) {
    o.log(`${o.video}: not filmed (${why()})`);
    o.experiment.warnings.push(`${why()}: film skipped`);
  } else if (o.video) {
    o.log(`${o.video}: filming one block per side`);
    const name = o.video;
    await extra('film', async () => {
      o.experiment.video = await filmOrWarn(o, name, () => film(o, name));
    });
  }
  await saveExperiment(o.dir, o.experiment);
  return o.experiment;
}

/** Profiled blocks per case not refused as a whole; a busy host costs that case's profiles, as it costs its pairs. */
async function profiles(
  o: Omit<BenchOptions, 'base' | 'pairs'>,
  sides: BenchOptions['base'][],
  prepare: (v: BenchOptions['base']) => Promise<void>,
): Promise<void> {
  if (!o.profile) return;
  const settings = o.profile;
  for (const name of o.cases) {
    if (o.experiment.refused_cases?.some((r) => r.case === name)) continue;
    try {
      const got = await profileCase({ ...o, settings, prepare }, name, caseOf(o.bench, name), sides);
      (o.experiment.profiles ??= []).push(...got.results);
      if (got.refusals.length) (o.experiment.profile_refusals ??= []).push(...got.refusals);
    } catch (error) {
      if (!(error instanceof Refusal) || !CASE_REFUSALS.has(error.validator)) throw error;
      o.log(`${name}: profiles refused (${error.validator}): ${error.message}`);
      (o.experiment.profile_refusals ??= []).push({ case: name, reason: `${error.validator}: ${error.message}` });
    }
    await saveExperiment(o.dir, o.experiment);
  }
}

export async function runCheck(o: Omit<BenchOptions, 'base' | 'pairs' | 'warmup'>): Promise<Experiment> {
  const release = await lockDevice(o.device.id);
  try {
    return await check(o);
  } finally {
    await release();
  }
}

/**
 * One case of a check. A check answers "does each case work, and what does it read?", so a case that fails is
 * recorded (refused on its primary, with the error) and the next case still runs, unless its recorder could not be
 * stopped.
 */
type Checked = { values: Record<string, number>; refused: Record<string, string>; probes?: ProbeDetail[] };

export async function checkCase(primary: string, measure: () => Promise<Checked>): Promise<Checked> {
  try {
    return await measure();
  } catch (error) {
    if (error instanceof RecorderStuck) throw error;
    const why =
      error instanceof Refusal
        ? `${error.validator}: ${error.message}`
        : `Failed: ${error instanceof Error ? error.message : String(error)}`;
    return { values: {}, refused: { [primary]: why } };
  }
}

async function check(o: Omit<BenchOptions, 'base' | 'pairs' | 'warmup'>): Promise<Experiment> {
  await saveExperiment(o.dir, o.experiment);
  await o.device.prepare();
  for (const name of o.cases) {
    const c = caseOf(o.bench, name);
    const b = await checkCase(c.primary, async () => {
      await install(o, o.head);
      await compile(o, o.head);
      const { result, others } = await watched(o, { case: name, block: 'check', role: o.head.role }, () =>
        measureBlock({ ...o, base: o.head, pairs: 1, warmup: 0, runs: 1 }, name, { ...c, runs: 1 }, o.head, 'check'),
      );
      // A check decides nothing, so a busy host is a warning on its values, never a wait or a refusal.
      if (others.busiest > limit())
        o.experiment.warnings.push(
          `${name}: other processes used ${others.busiest.toFixed(1)} of ${cpus().length} cores (limit ${limit()}) for 5 s during it (${busyWith(others.busiestTop)}): values from a busy machine`,
        );
      return result;
    });
    const probe = b.probes?.[0];
    o.experiment.checks.push({ case: name, values: b.values, refused: b.refused, ...(probe && { probe }) });
    o.log(
      `${name}: ${Object.keys(b.refused).includes(c.primary) ? `refused: ${b.refused[c.primary]}` : `${c.primary} ${fmt(b.values[c.primary])}`}`,
    );
    // Saved after every case, so a check cut short keeps what it measured.
    await saveExperiment(o.dir, o.experiment);
  }
  await profiles({ ...o, warmup: 0 }, [o.head], async (v) => {
    await install(o, v);
    await compile(o, v);
  });
  await saveExperiment(o.dir, o.experiment);
  return o.experiment;
}
