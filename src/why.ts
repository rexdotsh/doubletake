import { metricInfo } from './metrics.ts';
import type { ProfileResult } from './profile/result.ts';
import { COMPONENTS, type ProbeDetail } from './probe.ts';
import { change, value, verdict } from './report.ts';
import type { Comparison } from './stats.ts';
import type { Experiment, Series } from './store.ts';
import { isRecord } from './util.ts';

// `doubletake why`: facts an experiment already holds that moved with a case's primary, ranked, each with the
// record it comes from, then commands that would tell more. A suspect is a co-mover, never a proven cause.

/**
 * One fact that moved with the primary. `ms`: its size in ms, where it has one, for ranking. `lead`: not a verdict
 * (an undeclared phase, a profile row): tested on its own, not corrected with the others, so a pointer to read.
 */
type Suspect = { rule: string; fact: string; source: string; ms?: number; lead?: boolean };
type CaseWhy = { case: string; primary: string; moved: boolean; suspects: Suspect[]; next: string[] };
export type Why = { id: string; cases: CaseWhy[]; refused: { case: string; validator: string; message: string }[] };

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
/** The verdicts' own minimum: fewer pairs never decide. */
const MIN_PAIRS = 6;
/**
 * An undeclared phase has no verdict. It is a lead when it would have passed one: enough pairs, its interval clear
 * of zero and its signed-rank p under 5% split over every undeclared phase of the case (Bonferroni).
 */
const lead = (c: Comparison, tests: number) =>
  c.verdict_kind === 'untested' && c.n >= MIN_PAIRS && c.lo * c.hi > 0 && c.p < 0.05 / Math.max(1, tests);
const isMs = (metric: string) => metricInfo(metric)?.unit === 'ms';
/** Head minus base of the medians, in the metric's unit. */
const delta = (c: Comparison) => c.head - c.base;
const line = (c: Comparison) =>
  `${c.metric} ${value(c.metric, c.base)} → ${value(c.metric, c.head)}, ${change(c)}, ${verdict(c)}`;

function phases(s: Series): Suspect[] {
  const all = s.secondaries.filter((c) => c.metric.startsWith('phase.'));
  const untested = all.filter((c) => c.verdict_kind === 'untested').length;
  return all
    .filter((c) => moved(c) || lead(c, untested))
    .toSorted((a, b) => Math.abs(delta(b)) - Math.abs(delta(a)))
    .slice(0, TOP)
    .map((c): Suspect => ({
      rule: 'phase',
      fact: moved(c) ? line(c) : `${line(c)} (undeclared, p ${c.p.toFixed(3)} over ${untested} phases)`,
      source: `series[${s.case}].secondaries`,
      ms: Math.abs(delta(c)),
      lead: moved(c) ? undefined : true,
    }));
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
          lead: true as const,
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
    if (
      s.secondaries.some((c) => c.metric === metric && moved(c)) &&
      base[field] !== undefined &&
      head[field] !== undefined
    )
      out.push({ rule: field, fact: `${field} ${base[field]} → ${head[field]}`, source });
  return out;
}

/** A component's renders; absent from a list cut at its cap, unknown (never 0). */
const rendersOf = (d: ProbeDetail, name: string): number | undefined => {
  const found = d.components?.find((c) => c.name === name);
  if (found) return found.renders;
  return d.components && d.components.length < COMPONENTS ? 0 : undefined;
};

function componentDeltas(base: ProbeDetail, head: ProbeDetail) {
  const names = new Set([...(base.components ?? []), ...(head.components ?? [])].map((c) => c.name));
  return [...names]
    .flatMap((name) => {
      const [b, h] = [rendersOf(base, name), rendersOf(head, name)];
      return b === undefined || h === undefined ? [] : [{ name, base: b, head: h }];
    })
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

/** Flags a re-run replaces (with whether they take a value): its own case, pairs and profiling, and run plumbing. */
const REPLACED = new Map([
  ['--case', true],
  ['--pairs', true],
  ['--profile', false],
  ['--profile-pairs', true],
  ['--why', true],
  ['--id', true],
  ['--json', false],
  ['--detach', false],
  ['--video', true],
]);
const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);

/**
 * The command line that reruns `case` as the experiment was run, with `extra` flags, quoted for a POSIX shell. A
 * `--host` run's invocation is the host's (its paths are there); a record from before invocations were kept says so.
 */
function rerun(e: Experiment, name: string, extra: string[]): string {
  if (!e.invocation)
    return `# rerun the bench with --case ${quote(name)} ${extra.join(' ')} (this record predates kept invocations)`;
  const kept: string[] = [];
  for (let i = 0; i < e.invocation.length; i++) {
    const arg = e.invocation[i] ?? '';
    const flag = arg.split('=')[0] ?? arg;
    if (REPLACED.has(flag)) {
      if (REPLACED.get(flag) && !arg.includes('=')) i++;
      continue;
    }
    kept.push(arg);
  }
  const command = ['doubletake', ...kept, '--case', name, ...extra].map(quote).join(' ');
  return e.via ? `${command}   # on the device host (${e.via.ssh}), whose paths these are` : command;
}

export function whyOf(e: Experiment, blocks: readonly BlockLoad[] = [], only?: readonly string[]): Why {
  const wanted = (name: string) => !only?.length || only.includes(name);
  const cases = e.series
    .filter((s) => wanted(s.case))
    .map((s) => {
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
        next.push(
          `${rerun(e, s.case, ['--pairs', '0', '--profile'])}   # profiles only: where the time went, per function`,
        );
      if (refusedProfile.length) next.push(`# profiles refused: ${refusedProfile.map((r) => r.reason).join('; ')}`);
      if (profiled) next.push(`doubletake report ${e.id}   # the profile tables and flame graphs for ${s.case}`);
      if (s.secondaries.some((c) => c.metric.startsWith('phase.')))
        next.push(`doubletake timeline ${e.id} --case '${s.case}'   # each launch's marks and the median waterfalls`);
      if (p.verdict_kind === 'underpowered' && p.needed_pairs)
        next.push(
          `${rerun(e, s.case, ['--pairs', String(p.needed_pairs)])}   # enough pairs for a verdict at this effect`,
        );
      if (suspects[0]?.rule === 'host-load')
        next.push(`${rerun(e, s.case, ['--pairs', 'auto'])}   # again, with nothing else running on the machine`);
      return { case: s.case, primary: line(p), moved: moved(p), suspects, next };
    });
  return { id: e.id, cases, refused: (e.refused_cases ?? []).filter((r) => wanted(r.case)) };
}

const list = (xs: readonly Suspect[]) =>
  xs.map((s, i) => `  ${i + 1}. [${s.rule}] ${s.fact}\n     from ${s.source}`).join('\n');

export function whyText(why: Why): string {
  const parts = why.cases.map((w) => {
    const head = `${w.case}: ${w.primary}`;
    const next = w.next.length ? `\n  next:\n${w.next.map((n) => `    ${n}`).join('\n')}` : '';
    if (!w.moved && !w.suspects.length) return `${head}\n  the primary did not move: nothing to explain${next}`;
    const verified = w.suspects.filter((s) => !s.lead);
    const leads = w.suspects.filter((s) => s.lead);
    const body = [
      verified.length ? list(verified) : '  no declared metric moved with it',
      ...(leads.length
        ? ['  leads (each tested alone, not corrected across rows: read them, do not quote them):', list(leads)]
        : []),
    ].join('\n');
    return `${head}\n${body}${next}`;
  });
  const refused = why.refused.map((r) => `${r.case}: refused (${r.validator}): ${r.message}`);
  return [
    `doubletake why ${why.id}: what moved with each primary (co-movers from this experiment's records, not proven causes)`,
    ...parts,
    ...refused,
  ].join('\n\n');
}
