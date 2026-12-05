// The SwiftUI sample's bench: the same marker protocol as the React Native SDK, written by sdk/swift.
export default {
  app: { ios: 'dev.doubletake.native' },
  cases: {
    'cold start': {
      launch: { until: 'mark:home' },
      primary: 'launch.ttfd',
      metrics: ['cpu.time', 'cpu.ui', 'memory.peak'],
    },
    // 20 taps on the button at the top, each given time to settle before the next.
    tap: {
      setup: ['launch', { wait: 'mark:home' }],
      run: [{ repeat: [{ tap: [0.5, 0.15] }, { sleep: '1s' }], times: 20 }],
      primary: 'interaction.p50',
      metrics: ['interaction.p95', 'interaction.n', 'interaction.settle', 'cpu.time'],
      runs: 1,
    },
  },
};
