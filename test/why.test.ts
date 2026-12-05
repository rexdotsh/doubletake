import { expect, test } from 'bun:test';
import type { ProfileResult } from '../src/profile/result.ts';
import type { Comparison } from '../src/stats.ts';
import type { Experiment, Series } from '../src/store.ts';
import { type BlockLoad, isBlockLoad, whyOf, whyText } from '../src/why.ts';

const cmp = (
  metric: string,
  base: number,
  head: number,
  kind: Comparison['verdict_kind'] = 'worse',
  { n = 8, p = 0.01 } = {},
): Comparison => ({
  metric,
  n,
  base,
  head,
  estimate: head / base - 1,
  lo: (head / base - 1) * 0.8,
  hi: (head / base - 1) * 1.2,
  relative: true,
  confidence: 0.95,
  p,
  bound: 0.02,
  better: 'lower',
  verdict_kind: kind,
  decided: kind === 'worse' || kind === 'better',
  needed_pairs: kind === 'underpowered' ? 30 : null,
});

const series = (over: Partial<Series>): Series => ({
  case: 'cold start',
  primary: cmp('launch.ttfd', 1000, 1200),
  secondaries: [],
  refused: {},
  pairs: 8,
  stopped: 'decided',
  minutes: 4,
  ...over,
});

const experiment = (s: Series[], extra: Partial<Experiment> = {}): Experiment => ({
  schema: 'doubletake.experiment.v1',
  id: 'exp_why',
  kind: 'experiment',
  created: '2026-01-01T00:00:00Z',
  file: 'app.bench.ts',
  comparison: 'builds',
  device: { platform: 'ios', name: 'sim', os: '27', id: 'x', host: '' },
  variants: [
    { role: 'base', label: 'base', appId: 'a', spec: 'base.app', artifact: '/b/base.app' },
    { role: 'head', label: 'head', appId: 'a', spec: 'head.app', artifact: '/b/head.app' },
  ],
  plan: { pairs: 8, runs: 3, warmup_runs: 1, warmup_blocks: 1, order: 'ABBA', install: 'sequential' },
  decided: true,
  series: s,
  checks: [],
  warnings: [],
  invocation: {
    argv: 'bench app.bench.ts --base /b/base.app --head HEAD --device SIM --case x --pairs=12 --json'
      .split(' ')
      .map((a) => ({ HEAD: "/b/it's head.app", SIM: 'Sim A' })[a] ?? a),
    cwd: '/work/my app',
  },
  ...extra,
});

const row = (name: string, self: number, total: number, call?: 'slower' | 'faster') => ({
  key: name,
  name,
  module: 'app',
  self: { base: 10, head: 10 + self, delta: self, lo: self * 0.8, hi: self * 1.2, up: 6, n: 6, ...(call && { call }) },
  total: {
    base: 50,
    head: 50 + total,
    delta: total,
    lo: total * 0.8,
    hi: total * 1.2,
    up: 6,
    n: 6,
    ...(call && { call }),
  },
});
const profile = (functions: ReturnType<typeof row>[]): ProfileResult => ({
  case: 'cold start',
  kind: 'js',
  profiler: 'hermes',
  sides: [],
  notes: [],
  diff: { pairs: 6, ms: { base: 0, head: 0, delta: 0, lo: 0, hi: 0, up: 0, n: 6 }, modules: [], functions },
});
const load = (role: string, cores: number, block = 'p1'): BlockLoad => ({
  case: 'cold start',
  block,
  role,
  others_mean_cores: cores,
});
const only = (why: ReturnType<typeof whyOf>) => {
  const [w] = why.cases;
  if (!w) throw new Error('no case');
  return w;
};

test('verdicts first, ranked by ms; undeclared phases and profile rows only as labeled leads', () => {
  const s = series({
    secondaries: [
      cmp('phase.js.load->js.run', 300, 480),
      cmp('phase.first.frame->home', 200, 205, 'unclear'),
      // Undeclared: a lead with enough pairs and a p that survives the split over 3 phases; not with 2 pairs.
      cmp('phase.rn.start->js.load', 100, 140, 'untested', { p: 0.004 }),
      cmp('phase.js.run->first.frame', 50, 90, 'untested', { n: 2, p: 0.5 }),
      cmp('cpu.js', 400, 560),
      cmp('cpu.ui', 300, 310),
      cmp('memory.peak', 100, 101, 'same'),
      cmp('net.requests', 4, 6),
    ],
  });
  const w = only(
    whyOf(
      experiment([s], { profiles: [profile([row('parse', 140, 150, 'slower'), row('fast', -30, -30, 'faster')])] }),
    ),
  );
  expect(w.suspects.filter((x) => !x.lead).map((x) => x.rule)).toEqual(['phase', 'dominant-thread', 'mover']);
  expect(w.suspects.filter((x) => x.lead).map((x) => x.fact.split(' ')[0])).toEqual([
    'parse',
    'phase.rn.start->js.load',
  ]);
  expect(w.suspects.find((x) => x.lead && x.rule === 'phase')?.fact).toContain('(undeclared, p 0.004 over 2 phases)');
  expect(w.suspects.some((x) => x.fact.startsWith('fast') || x.fact.includes('js.run->first.frame'))).toBe(false);
  const text = whyText(whyOf(experiment([s])));
  expect(text).toContain('leads (each tested alone, not corrected across rows');
});

test('the re-run comes from the recorded invocation, quoted, with its device flags; old records say so', () => {
  const s = series({ primary: cmp('cpu.time', 500, 650) });
  const [next] = only(whyOf(experiment([s]))).next;
  expect(next).toBe(
    "cd '/work/my app' && doubletake bench app.bench.ts --base /b/base.app --head '/b/it'\\''s head.app' --device 'Sim A' --case 'cold start' --pairs 0 --profile   # profiles only: where the time went, per function",
  );
  // A --host run keeps the client's command line, so the re-run stages through the host again.
  const argv = [
    'bench',
    'b.ts',
    '--base',
    'a.app',
    '--head',
    'b.app',
    '--host',
    'ssh mac',
    '--host-init',
    '. ~/env.sh',
  ];
  const remote = only(whyOf(experiment([s], { invocation: { argv, cwd: '/w' } }))).next[0];
  expect(remote).toStartWith(
    "cd /w && doubletake bench b.ts --base a.app --head b.app --host 'ssh mac' --host-init '. ~/env.sh' --case 'cold start'",
  );
  const old = only(whyOf(experiment([s], { invocation: undefined }))).next[0];
  expect(old).toContain('this record predates kept invocations');
  // Profiles refused: no profile command, the refusal instead.
  const refused = only(
    whyOf(experiment([s], { profile_refusals: [{ case: 'cold start', reason: 'not profileable' }] })),
  );
  expect(refused.next).toEqual(['# profiles refused: not profileable']);
});

test('uneven host load comes first and gets a quiet re-run; an underpowered primary gets its pairs', () => {
  const s = series({ primary: cmp('cpu.time', 500, 650), secondaries: [cmp('frames.janky', 2, 30)] });
  const blocks = [load('base', 0.4), load('head', 2.9), load('head', 9, 'warm'), load('base', 0.6, 'p2')];
  const w = only(whyOf(experiment([s]), blocks));
  expect(w.suspects.map((x) => x.rule)).toEqual(['host-load', 'frames']);
  expect(w.suspects[0]?.fact).toContain('2.9 cores beside head');
  expect(w.next.at(-1)).toContain('--pairs auto');
  const weak = series({ case: 'scroll', primary: cmp('cpu.time', 10, 12, 'underpowered') });
  const text = whyText(whyOf(experiment([weak])));
  expect(text).toContain('the primary did not move');
  expect(text).toContain('--case scroll --pairs 30');
  expect(isBlockLoad({ case: 'c', block: 'p1', role: 'base', others_mean_cores: 1 })).toBe(true);
  expect(isBlockLoad({ case: 'c' })).toBe(false);
});

const full = (renders: number) =>
  Array.from({ length: 40 }, (_, k) => ({ name: `C${k}`, renders: renders + 40 - k, mounts: 0 }));

test('probe facts need both sides measured: never a zero from absent data', () => {
  const probe = {
    base: { ms: 1000, components: [{ name: 'Row', renders: 20, mounts: 20 }], duplicates: 0 },
    // Row is not in head's full top-40 list: unknown there, not 0. Head never counted requests.
    head: { ms: 1000, components: full(100), duplicates: 3 },
  };
  const s = series({
    secondaries: [cmp('probe.renders', 40, 80), cmp('probe.requests', 3, 7), cmp('probe.duplicates', 0, 3)],
    probe,
  });
  const facts = only(whyOf(experiment([s]))).suspects.map((x) => x.fact);
  expect(facts.some((f) => f.startsWith('Row renders'))).toBe(false);
  expect(facts.some((f) => f.startsWith('requests'))).toBe(false);
  expect(facts).toContain('duplicates 0 → 3');
  // A short list is the whole list: absent there is 0.
  const short = series({
    secondaries: [cmp('probe.renders', 40, 80)],
    probe: { base: probe.base, head: { ms: 1, components: [{ name: 'Row', renders: 60, mounts: 0 }] } },
  });
  expect(only(whyOf(experiment([short]))).suspects.map((x) => x.fact)).toContain('Row renders 20 → 60 (+40)');
});

test('refused cases come in the same result, filtered by case', () => {
  const e = experiment([], {
    refused_cases: [
      { case: 'idle', validator: 'Background', message: 'busy' },
      { case: 'scroll', validator: 'Background', message: 'busy' },
    ],
  });
  expect(whyOf(e, [], ['idle'])).toEqual({
    id: 'exp_why',
    cases: [],
    refused: [{ case: 'idle', validator: 'Background', message: 'busy' }],
  });
  expect(whyText(whyOf(e, [], ['idle']))).not.toContain('scroll');
});
