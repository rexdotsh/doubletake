import { expect, test } from 'bun:test';
import type { ProfileResult } from '../src/profile/result.ts';
import type { Comparison } from '../src/stats.ts';
import type { Experiment, Series } from '../src/store.ts';
import { type BlockLoad, isBlockLoad, whyOf, whyText } from '../src/why.ts';

const cmp = (metric: string, base: number, head: number, kind: Comparison['verdict_kind'] = 'worse'): Comparison => ({
  metric,
  n: 8,
  base,
  head,
  estimate: head / base - 1,
  lo: (head / base - 1) * 0.8,
  hi: (head / base - 1) * 1.2,
  relative: true,
  confidence: 0.95,
  p: 0.01,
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
  ...extra,
});

test('suspects are the movers, ranked by ms; unmoved metrics and the wrong direction stay out', () => {
  const s = series({
    secondaries: [
      cmp('phase.js.load->js.run', 300, 480),
      cmp('phase.rn.start->js.load', 100, 110),
      cmp('phase.first.frame->home', 200, 205, 'unclear'),
      cmp('phase.js.run->first.frame', 50, 55, 'untested'),
      cmp('cpu.js', 400, 560),
      cmp('cpu.ui', 300, 310),
      cmp('memory.peak', 100, 101, 'same'),
      cmp('net.requests', 4, 6),
    ],
  });
  const profile: ProfileResult = {
    case: 'cold start',
    kind: 'js',
    profiler: 'hermes',
    sides: [],
    notes: [],
    diff: {
      pairs: 6,
      ms: { base: 0, head: 0, delta: 0, lo: 0, hi: 0, up: 0, n: 6 },
      modules: [],
      functions: [
        {
          key: 'f',
          name: 'parseCatalog',
          module: 'app',
          self: { base: 10, head: 150, delta: 140, lo: 120, hi: 160, up: 6, n: 6, call: 'slower' },
          total: { base: 0, head: 0, delta: 0, lo: 0, hi: 0, up: 0, n: 6 },
        },
        {
          key: 'g',
          name: 'faster',
          module: 'app',
          self: { base: 50, head: 20, delta: -30, lo: -40, hi: -20, up: 0, n: 6, call: 'faster' },
          total: { base: 0, head: 0, delta: 0, lo: 0, hi: 0, up: 0, n: 6 },
        },
      ],
    },
  };
  const [w] = whyOf(experiment([s], { profiles: [profile] }));
  // The undeclared phase (no verdict) still counts: its interval clears zero.
  expect(w?.suspects.map((x) => x.rule)).toEqual(['phase', 'dominant-thread', 'profile-js', 'phase', 'phase', 'mover']);
  expect(w?.suspects[0]?.fact).toContain('phase.js.load->js.run 300 ms → 480 ms');
  expect(w?.suspects[1]?.fact).toMatch(/^the JS thread moved most: cpu.js .*; also cpu.ui \+10.0 ms/);
  expect(w?.suspects[2]?.source).toBe('profiles[cold start, js, hermes].diff');
  expect(w?.suspects.some((x) => x.fact.includes('faster'))).toBe(false);
  // Profiled already: the next step is reading them, not recording them.
  expect(w?.next.join('\n')).not.toContain('--profile');
  expect(w?.next.join('\n')).toContain('doubletake timeline exp_why');
});

const load = (role: string, cores: number, block = 'p1'): BlockLoad => ({
  case: 'cold start',
  block,
  role,
  others_mean_cores: cores,
});

test('an unprofiled move gets the exact profile command; uneven host load comes first', () => {
  const s = series({ primary: cmp('cpu.time', 500, 650), secondaries: [cmp('frames.hitch.ratio', 2, 30)] });
  const blocks = [load('base', 0.4), load('head', 2.9), load('head', 9, 'warm'), load('base', 0.6, 'p2')];
  const [w] = whyOf(experiment([s]), blocks);
  expect(w?.suspects[0]?.rule).toBe('host-load');
  expect(w?.suspects[0]?.fact).toContain('2.9 cores beside head');
  expect(w?.suspects[1]?.rule).toBe('frames');
  expect(w?.next[0]).toBe(
    "doubletake bench app.bench.ts --base '/b/base.app' --head '/b/head.app' --case 'cold start' --pairs 0 --profile   # profiles only: where the time went, per function",
  );
  expect(whyText(experiment([s]), [w ?? { case: '', primary: '', moved: false, suspects: [], next: [] }])).toContain(
    'not proven causes',
  );
  expect(isBlockLoad({ case: 'c', block: 'p1', role: 'base', others_mean_cores: 1 })).toBe(true);
  expect(isBlockLoad({ case: 'c' })).toBe(false);
});

test('a primary that did not move has nothing to explain; an underpowered one gets the pairs it needs', () => {
  const still = series({ primary: cmp('launch.ttfd', 1000, 1001, 'same') });
  const weak = series({ case: 'scroll', primary: cmp('frames.hitch.ratio', 10, 12, 'underpowered') });
  const [a, b] = whyOf(experiment([still, weak]));
  expect(a?.moved).toBe(false);
  expect(a && whyText(experiment([still]), [a])).toContain('the primary did not move');
  expect(b?.next.join('\n')).toContain("--case 'scroll' --pairs 30");
  expect(b && whyText(experiment([weak]), [b])).toContain('--pairs 30');
});

test('renders and duplicate requests come from the probe only when their metric moved', () => {
  const probe = {
    base: { ms: 1000, components: [{ name: 'Row', renders: 20, mounts: 20 }], duplicates: 0 },
    head: { ms: 1000, components: [{ name: 'Row', renders: 60, mounts: 20 }], duplicates: 3 },
  };
  const s = series({ secondaries: [cmp('probe.renders', 40, 80)], probe });
  const [w] = whyOf(experiment([s]));
  expect(w?.suspects.map((x) => x.fact)).toContain('Row renders 20 → 60 (+40)');
  expect(w?.suspects.some((x) => x.rule === 'duplicates')).toBe(false);
});
