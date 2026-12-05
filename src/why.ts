import { metricInfo } from './metrics.ts';
import type { ProfileResult } from './profile/result.ts';
import type { ProbeDetail } from './probe.ts';
import { change, value, verdict } from './report.ts';
import type { Comparison } from './stats.ts';
import type { Experiment, Series } from './store.ts';
import { isRecord } from './util.ts';

// `doubletake why`: facts an experiment already holds that moved with a case's primary, ranked, each with the
// record it comes from, then commands that would tell more. A suspect is a co-mover, never a proven cause.

/** One fact that moved with the primary. `ms`: its size in ms, where it has one, for ranking. */
type Suspect = { rule: string; fact: string; source: string; ms?: number };
export type CaseWhy = { case: string; primary: string; moved: boolean; suspects: Suspect[]; next: string[] };

/** What blocks.ndjson says about other processes during one block. */
export type BlockLoad = { case: string; block: string; role: string; others_mean_cores: number; failed?: boolean };

export function isBlockLoad(x: unknown): x is BlockLoad {
  return (
    isRecord(x) &&
    typeof x.case === 'string' &&
    typeof x.block === 'string' &&
    typeof x.role === 'string' &&
    typeof x.others_mean_cores === 'number'
  );
}

const THREADS = new Set(['cpu.js', 'cpu.ui', 'cpu.render', 'cpu.gc']);
const THREAD_NAMES: Record<string, string> = {
  'cpu.js': 'the JS thread',
  'cpu.ui': 'the main (UI) thread',
  'cpu.render': 'the render thread',
  'cpu.gc': "Hermes's GC thread",
};
const FRAMES = new Set(['frames.hitch.ratio', 'frames.dropped', 'frames.hitch.worst', 'frames.janky', 'js.stall']);
/** Other work beside the app that differs by more than this many cores between the sides is worth naming. */
const LOAD_GAP_CORES = 1;
const TOP = 3;

const moved = (c: Comparison) => c.verdict_kind === 'better' || c.verdict_kind === 'worse';
/** A phase the bench did not declare gets no verdict; its interval clearing zero is still a fact, shown as `·`. */
const shifted = (c: Comparison) => moved(c) || (c.verdict_kind === 'untested' && c.lo * c.hi > 0);
const isMs = (metric: string) => metricInfo(metric)?.unit === 'ms';
/** Head minus base of the medians, in the metric's unit. */
const delta = (c: Comparison) => c.head - c.base;
const line = (c: Comparison) =>
  `${c.metric} ${value(c.metric, c.base)} → ${value(c.metric, c.head)}, ${change(c)}, ${verdict(c)}`;

function phases(s: Series): Suspect[] {
  const moving = s.secondaries.filter((c) => c.metric.startsWith('phase.') && shifted(c));
  return moving
    .toSorted((a, b) => Math.abs(delta(b)) - Math.abs(delta(a)))
    .slice(0, TOP)
    .map((c) => ({ rule: 'phase', fact: line(c), source: `series[${s.case}].secondaries`, ms: Math.abs(delta(c)) }));
}

function threads(s: Series): Suspect[] {
  const moving = s.secondaries.filter((c) => THREADS.has(c.metric) && moved(c));
  const [top, ...rest] = moving.toSorted((a, b) => Math.abs(delta(b)) - Math.abs(delta(a)));
  if (!top) return [];
  const also = rest.map((c) => `${c.metric} ${signedMs(delta(c))}`).join(', ');
  return [
    {
      rule: 'dominant-thread',
      fact: `${THREAD_NAMES[top.metric] ?? top.metric} moved most: ${line(top)}${also ? `; also ${also}` : ''}`,
      source: `series[${s.case}].secondaries`,
      ms: Math.abs(delta(top)),
    },
  ];
}

/**
 * A profile diff's functions that moved in the primary's direction: the largest by self time, then the innermost
 * by total time (the smallest total that moved: the function a slower stack passes through last, not `main`).
 */
function profileMovers(s: Series, profiles: readonly ProfileResult[], worse: boolean): Suspect[] {
  const call = worse ? 'slower' : 'faster';
  return profiles
    .filter((p) => p.case === s.case && p.diff)
    .flatMap((p) => {
      const rows = p.diff?.functions ?? [];
      const self = rows
        .filter((f) => f.self.call === call)
        .toSorted((a, b) => Math.abs(b.self.delta) - Math.abs(a.self.delta))
        .slice(0, TOP);
      const inner = rows
        .filter((f) => f.total.call === call && !self.includes(f))
        .toSorted((a, b) => a.total.base + a.total.head - (b.total.base + b.total.head))
        .slice(0, 2);
      const source = `profiles[${s.case}, ${p.kind}, ${p.profiler}].diff`;
      return [
        ...self.map((f) => ({ f, what: 'self' as const })),
        ...inner.map((f) => ({ f, what: 'total' as const })),
      ].map(({ f, what }) => {
        const c = f[what];
        return {
          rule: `profile-${p.kind}`,
          fact: `${f.name}${f.module ? ` (${f.module})` : ''} ${what} ${signedMs(c.delta)} [${signedMs(c.lo)} … ${signedMs(c.hi)}], ${c.base.toFixed(1)} → ${c.head.toFixed(1)} ms, up in ${c.up}/${c.n} pairs`,
          source,
          ms: Math.abs(c.delta),
        };
      });
    });
}

function probeMovers(s: Series): Suspect[] {
  const { base, head } = s.probe ?? {};
  if (!base || !head) return [];
  const out: Suspect[] = [];
  const source = `series[${s.case}].probe (each side's median run)`;
  if (s.secondaries.some((c) => c.metric === 'probe.renders' && moved(c))) {
    const renders = componentDeltas(base, head);
    for (const r of renders.slice(0, TOP))
      out.push({
        rule: 'renders',
        fact: `${r.name} renders ${r.base} → ${r.head} (${signed(r.head - r.base)})`,
        source,
      });
  }
  for (const [metric, field] of [
    ['probe.duplicates', 'duplicates'],
    ['probe.requests', 'requests'],
  ] as const)
    if (s.secondaries.some((c) => c.metric === metric && moved(c)))
      out.push({ rule: field, fact: `${field} ${base[field] ?? 0} → ${head[field] ?? 0}`, source });
  return out;
}

const rendersOf = (d: ProbeDetail, name: string) => d.components?.find((c) => c.name === name)?.renders ?? 0;

function componentDeltas(base: ProbeDetail, head: ProbeDetail) {
  const names = new Set([...(base.components ?? []), ...(head.components ?? [])].map((c) => c.name));
  return [...names]
    .map((name) => ({ name, base: rendersOf(base, name), head: rendersOf(head, name) }))
    .filter((r) => r.base !== r.head)
    .toSorted((a, b) => Math.abs(b.head - b.base) - Math.abs(a.head - a.base));
}

function others(s: Series): Suspect[] {
  return s.secondaries
    .filter((c) => moved(c) && !c.metric.startsWith('phase.') && !THREADS.has(c.metric))
    .map((c): Suspect => ({
      rule: FRAMES.has(c.metric) || c.metric.startsWith('interaction.') ? 'frames' : 'mover',
      fact: line(c),
      source: `series[${s.case}].secondaries`,
      ms: isMs(c.metric) ? Math.abs(delta(c)) : undefined,
    }));
}

/** Mean cores other processes used beside the app over each side's timed blocks of a case. */
function hostLoad(s: Series, blocks: readonly BlockLoad[]): Suspect[] {
  const timed = blocks.filter((b) => b.case === s.case && !b.failed && /^p\d+$/.test(b.block));
  const mean = (role: string) => {
    const mine = timed.filter((b) => b.role === role);
    return mine.length ? mine.reduce((t, b) => t + b.others_mean_cores, 0) / mine.length : undefined;
  };
  const [base, head] = [mean('base'), mean('head')];
  if (base === undefined || head === undefined || Math.abs(head - base) < LOAD_GAP_CORES) return [];
  return [
    {
      rule: 'host-load',
      fact: `other processes used ${head.toFixed(1)} cores beside head's blocks and ${base.toFixed(1)} beside base's: the move may be the machine's, not the build's`,
      source: 'blocks.ndjson (others_mean_cores, timed blocks)',
    },
  ];
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const signedMs = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)} ms`;

/** The command line that reruns `case` on the same builds, with `extra` flags. */
function rerun(e: Experiment, name: string, extra: string): string {
  const [base, head] = e.variants;
  const side = (v: typeof base) => (v?.artifact ?? v?.spec ?? '?').replace(/'/g, '');
  return `doubletake bench ${e.file} --base '${side(base)}' --head '${side(head)}' --case '${name}' ${extra}`;
}

export function whyOf(e: Experiment, blocks: readonly BlockLoad[] = []): CaseWhy[] {
  return e.series.map((s) => {
    const p = s.primary;
    const worse = p.verdict_kind === 'worse';
    const suspects = [...phases(s), ...threads(s), ...profileMovers(s, e.profiles ?? [], worse), ...probeMovers(s)];
    suspects.push(...others(s));
    // Ranked by size in ms where there is one; the host's load always first, since it can explain everything.
    suspects.sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1));
    suspects.unshift(...hostLoad(s, blocks));
    const next: string[] = [];
    const profiled = (e.profiles ?? []).some((r) => r.case === s.case);
    const refusedProfile = (e.profile_refusals ?? []).filter((r) => r.case === s.case);
    if (moved(p) && !profiled && !refusedProfile.length)
      next.push(`${rerun(e, s.case, '--pairs 0 --profile')}   # profiles only: where the time went, per function`);
    if (refusedProfile.length) next.push(`# profiles refused: ${refusedProfile.map((r) => r.reason).join('; ')}`);
    if (profiled) next.push(`doubletake report ${e.id}   # the profile tables and flame graphs for ${s.case}`);
    if (s.secondaries.some((c) => c.metric.startsWith('phase.')))
      next.push(`doubletake timeline ${e.id} --case '${s.case}'   # each launch's marks and the median waterfalls`);
    if (p.verdict_kind === 'underpowered' && p.needed_pairs)
      next.push(`${rerun(e, s.case, `--pairs ${p.needed_pairs}`)}   # enough pairs for a verdict at this effect`);
    if (suspects[0]?.rule === 'host-load')
      next.push(`${rerun(e, s.case, '--pairs auto')}   # again, with nothing else running on the machine`);
    return { case: s.case, primary: line(p), moved: moved(p), suspects, next };
  });
}

export function whyText(e: Experiment, whys: readonly CaseWhy[]): string {
  const parts = whys.map((w) => {
    const head = `${w.case}: ${w.primary}`;
    const next = w.next.length ? `\n  next:\n${w.next.map((n) => `    ${n}`).join('\n')}` : '';
    if (!w.moved && !w.suspects.length) return `${head}\n  the primary did not move: nothing to explain${next}`;
    const suspects = w.suspects.length
      ? w.suspects.map((s, i) => `  ${i + 1}. [${s.rule}] ${s.fact}\n     from ${s.source}`).join('\n')
      : '  nothing else this experiment recorded moved with it';
    return `${head}\n${suspects}${next}`;
  });
  const refused = (e.refused_cases ?? []).map((r) => `${r.case}: refused (${r.validator}): ${r.message}`);
  return [
    `doubletake why ${e.id}: what moved with each primary (co-movers from this experiment's records, not proven causes)`,
    ...parts,
    ...refused,
  ].join('\n\n');
}
