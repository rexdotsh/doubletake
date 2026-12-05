// The Compose sample's bench: the same marker protocol as the React Native SDK, written by sdk/kotlin.
export default {
  app: { android: 'dev.doubletake.compose' },
  cases: {
    'cold start': {
      launch: { until: 'mark:home', timeline: true },
      primary: 'launch.ttfd',
      metrics: ['launch.ttid', 'cpu.time', 'cpu.ui', 'memory.peak'],
    },
    // A warm-up scroll in setup: the timed one measures steady scrolling, not the first rows' first composition.
    scroll: {
      setup: ['launch', { wait: 'mark:home' }, { scroll: 'down', times: 2 }, { scroll: 'up', times: 3 }],
      run: [{ scroll: 'down', times: 10 }, { sleep: '1s' }],
      primary: 'frames.hitch.ratio',
      metrics: ['frames.dropped', 'frames.hitch.worst', 'frames.janky', 'frames.p90', 'cpu.time'],
    },
    // 20 taps on the box at the top, each given time to settle before the next.
    tap: {
      setup: ['launch', { wait: 'mark:home' }],
      run: [{ repeat: [{ tap: [0.5, 0.12] }, { sleep: '1s' }], times: 20 }],
      primary: 'interaction.p50',
      metrics: ['interaction.p95', 'interaction.n', 'interaction.settle', 'cpu.time'],
      runs: 1,
    },
  },
};
