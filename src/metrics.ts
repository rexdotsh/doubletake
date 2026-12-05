export type Better = 'lower' | 'higher';
type Unit = 'ms' | 'MiB' | 'count' | 'bytes' | '%' | 'ms/s' | 'fps';
export type Platform = 'ios' | 'android';

export type MetricInfo = {
  unit: Unit;
  better: Better;
  /** Where the number comes from, as the report's method section says it. */
  source: string;
  platforms: readonly Platform[];
  /** Needs the doubletake SDK in the app. */
  sdk?: true;
};

const both = ['ios', 'android'] as const;

export const METRICS: Record<string, MetricInfo> = {
  'launch.ttid': {
    unit: 'ms',
    better: 'lower',
    source: '`am start -W` TotalTime: the launch to the first frame',
    platforms: ['android'],
  },
  'launch.ttfd': {
    unit: 'ms',
    better: 'lower',
    source: "the launch command to the case's `until` mark",
    platforms: both,
    sdk: true,
  },
  'launch.visual': {
    unit: 'ms',
    better: 'lower',
    source:
      "screen recording: the process start (Android: the kernel's start time, 10 ms ticks, on screenrecord's own frame clock from Android 14) to the frame after which the screen stays within 1% of its final image",
    platforms: both,
  },
  'interaction.p50': {
    unit: 'ms',
    better: 'lower',
    source:
      "each tap in the run, from the finger's touch to the first change on screen, median. iOS: the app's own touch dispatch (UIKit's debug log) to the recording's first frame that differs, on the recorder's clock (aligned by its start message: a constant offset of some ms, alike on both sides, so compare sides, not tools); Android: the input trace's touch-down to the app's first frame presented after it (Perfetto FrameTimeline, API 35+)",
    platforms: both,
  },
  'interaction.p95': {
    unit: 'ms',
    better: 'lower',
    source: 'as interaction.p50, the 95th percentile (nearest rank) of the taps in the run; refused below 20 taps',
    platforms: both,
  },
  'interaction.n': {
    unit: 'count',
    better: 'higher',
    source: 'taps measured in the run (a tap that changed nothing refuses every tap metric)',
    platforms: both,
  },
  'interaction.settle': {
    unit: 'ms',
    better: 'lower',
    source:
      "each tap in the run, from the finger's touch to its last change before the screen held still for 300 ms (iOS: the recording; Android: the app's frames), median",
    platforms: both,
  },
  'run.duration': {
    unit: 'ms',
    better: 'lower',
    source: "the run's steps, wall time on the device host",
    platforms: both,
  },
  'cpu.time': {
    unit: 'ms',
    better: 'lower',
    source: "the app process's user + system CPU time over the run",
    platforms: both,
  },
  'cpu.idle': {
    unit: 'ms/s',
    better: 'lower',
    source: "the app's CPU time per second while it sits on a screen untouched",
    platforms: both,
  },
  'cpu.js': {
    unit: 'ms',
    better: 'lower',
    source:
      "the JS thread's CPU time over the run (`mqt_v_js`/`mqt_js` on Android, `com.facebook.react.runtime.JavaScript` or the bridge's on iOS), Hermes's GC on it included",
    platforms: both,
  },
  'cpu.ui': {
    unit: 'ms',
    better: 'lower',
    source: "the main (UI) thread's CPU time over the run",
    platforms: both,
  },
  'cpu.render': {
    unit: 'ms',
    better: 'lower',
    source: "Android's `RenderThread` CPU time over the run (iOS draws in a render server outside the app)",
    platforms: ['android'],
  },
  'cpu.gc': {
    unit: 'ms',
    better: 'lower',
    source: "Hermes's background GC thread (`hades`) CPU time over the run; its work on the JS thread is in `cpu.js`",
    platforms: both,
  },
  'memory.peak': {
    unit: 'MiB',
    better: 'lower',
    source: "iOS: footprint's peak physical footprint; Android: VmHWM (peak RSS)",
    platforms: both,
  },
  'memory.end': {
    unit: 'MiB',
    better: 'lower',
    source: 'iOS: physical footprint; Android: PSS from `dumpsys meminfo`, at the end of the run',
    platforms: both,
  },
  'memory.growth': {
    unit: 'MiB',
    better: 'lower',
    source:
      'iOS: physical footprint; Android: PSS from `dumpsys meminfo`, at the end of the window minus at its start (repeat a round trip to find leaks)',
    platforms: both,
  },
  'frames.idle': {
    unit: 'fps',
    better: 'lower',
    source: '`dumpsys gfxinfo`: frames the app drew per second while it sat untouched (something animating at rest)',
    platforms: ['android'],
  },
  'frames.long': {
    unit: 'count',
    better: 'lower',
    source: '`dumpsys gfxinfo` histogram: frames that took 100 ms or more (a visible stall)',
    platforms: ['android'],
  },
  'visual.flashes': {
    unit: 'count',
    better: 'lower',
    source:
      'screen recording: the near-white (or near-black) share of the frame (or an edge strip, filling it) rising by 25 points and falling back within 300 ms',
    platforms: both,
  },
  'visual.freeze': {
    unit: 'ms',
    better: 'lower',
    source:
      'screen recording: the longest the screen held still between its first change and visually complete (refused when it never held still for 500 ms at the end)',
    platforms: both,
  },
  'visual.jumps': {
    unit: 'count',
    better: 'lower',
    source:
      'screen recording: changes after the screen had held still for 300 ms, before visually complete (layout shifts, late content)',
    platforms: both,
  },
  'frames.total': {
    unit: 'count',
    better: 'higher',
    source: '`dumpsys gfxinfo`: frames the UI thread rendered in the run',
    platforms: ['android'],
  },
  'frames.janky': {
    unit: 'count',
    better: 'lower',
    source: '`dumpsys gfxinfo`: janky frames in the run',
    platforms: ['android'],
  },
  'frames.janky.pct': {
    unit: '%',
    better: 'lower',
    source: '`dumpsys gfxinfo`: janky frames as a share of rendered frames',
    platforms: ['android'],
  },
  'frames.p90': {
    unit: 'ms',
    better: 'lower',
    source: '`dumpsys gfxinfo`: 90th percentile frame time',
    platforms: ['android'],
  },
  'frames.hitch.ratio': {
    unit: 'ms/s',
    better: 'lower',
    source:
      "Apple's hitch time ratio: time frames were shown late (whole display intervals past their deadline) per second of the run. Android: Perfetto FrameTimeline, each app frame's lateness in refresh intervals, from its deadline to the display frame that showed it and that frame's present (API 33+; refused when the trace's coverage or data is incomplete); iOS: the Swift SDK's CADisplayLink, callbacks late against the previous one's target: a main-thread proxy that misses render-server hitches and counts a stall on a static screen",
    platforms: both,
  },
  'frames.dropped': {
    unit: 'count',
    better: 'lower',
    source: 'display intervals that frames were late by, summed (as `frames.hitch.ratio`)',
    platforms: both,
  },
  'frames.hitch.worst': {
    unit: 'ms',
    better: 'lower',
    source: 'the longest single hitch in the run (as `frames.hitch.ratio`)',
    platforms: both,
  },
  'js.frames.dropped': {
    unit: 'count',
    better: 'lower',
    source: 'SDK: JS frames (requestAnimationFrame) that came late, in frame intervals',
    platforms: both,
    sdk: true,
  },
  'js.stall': {
    unit: 'ms',
    better: 'lower',
    source: 'SDK: time JS frames were late beyond one interval (a busy JS thread)',
    platforms: both,
    sdk: true,
  },
  'net.requests': {
    unit: 'count',
    better: 'lower',
    source: 'SDK: XMLHttpRequest/fetch requests that finished',
    platforms: both,
    sdk: true,
  },
  'net.bytes': {
    unit: 'bytes',
    better: 'lower',
    source: 'SDK: response bytes (Content-Length, else the body)',
    platforms: both,
    sdk: true,
  },
  'react.commits': {
    unit: 'count',
    better: 'lower',
    source: 'SDK `onRender`: React Profiler commits (profiling builds only)',
    platforms: both,
    sdk: true,
  },
  'react.render': {
    unit: 'ms',
    better: 'lower',
    source: 'SDK `onRender`: React Profiler actual render time (profiling builds only)',
    platforms: both,
    sdk: true,
  },
  'probe.commits': {
    unit: 'count',
    better: 'lower',
    source: "the app's probe: React commits in the window",
    platforms: both,
  },
  'probe.renders': {
    unit: 'count',
    better: 'lower',
    source: "the app's probe: component renders (mounts included) in the window's commits",
    platforms: both,
  },
  'probe.requests': {
    unit: 'count',
    better: 'lower',
    source: "the app's probe: XMLHttpRequest/fetch requests started in the window",
    platforms: both,
  },
  'probe.duplicates': {
    unit: 'count',
    better: 'lower',
    source: "the app's probe: requests repeating an earlier one in the window (method, URL, query and body)",
    platforms: both,
  },
  'probe.bytes': {
    unit: 'bytes',
    better: 'lower',
    source: "the app's probe: response bytes (Content-Length, else the body)",
    platforms: both,
  },
};

export function metricInfo(name: string): MetricInfo | undefined {
  if (name.startsWith('mark.'))
    return {
      unit: 'ms',
      better: 'lower',
      source: 'the launch (or run start) to the mark',
      platforms: both,
      sdk: true,
    };
  if (/^phase\.[\w.-]+->[\w.-]+$/.test(name))
    return {
      unit: 'ms',
      better: 'lower',
      source: "a launch timeline: one mark to the launch's next mark",
      platforms: both,
    };
  return METRICS[name];
}

/** Counts compare exactly when stable; everything with a unit of time or size compares by log ratio. */
export function isCount(name: string): boolean {
  return metricInfo(name)?.unit === 'count';
}

export function words(name: string): [better: string, worse: string] {
  const info = metricInfo(name);
  if (!info) return ['better', 'worse'];
  if (info.unit === 'ms') return ['faster', 'slower'];
  if (info.unit === 'count') return info.better === 'lower' ? ['fewer', 'more'] : ['more', 'fewer'];
  return info.better === 'lower' ? ['less', 'more'] : ['more', 'less'];
}
