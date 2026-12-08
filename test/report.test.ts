import { expect, test } from 'bun:test';
import { card, summary } from '../src/report.ts';
import type { Experiment } from '../src/store.ts';

const experiment: Experiment = {
  schema: 'doubletake.experiment.v1',
  id: 'exp_test',
  kind: 'experiment',
  created: '2026-01-01T00:00:00Z',
  file: 'app.bench.ts',
  comparison: 'builds',
  device: { platform: 'android', name: 'emulator', os: '16', id: 'emulator-5554', host: '' },
  variants: [],
  plan: { pairs: 8, runs: 1, warmup_runs: 1, warmup_blocks: 1, order: 'ABBA', install: 'sequential' },
  decided: false,
  series: [],
  checks: [],
  warnings: [],
  refused_cases: [{ case: 'idle', validator: 'Background', message: 'other processes used 6 of 10 cores' }],
};

test('a case refused as a whole is in the summary and the card', () => {
  expect(summary(experiment)).toContain('idle  refused (Background): other processes used 6 of 10 cores');
  expect(card(experiment)).toContain('**idle**: refused (Background)');
});

test("a check's refusals share a line per reason", () => {
  const nosdk = 'NoSdk: the app wrote no doubletake start line (call start() from the SDK)';
  const text = summary({
    ...experiment,
    kind: 'check',
    refused_cases: [],
    checks: [
      {
        case: 'cold',
        values: { 'launch.ttid': 812 },
        refused: {
          'js.stall': nosdk,
          'net.requests': nosdk,
          'react.commits': nosdk,
          'mark.home': 'NoMarker: no home mark',
        },
      },
    ],
  });
  expect(text).toContain(`    js.stall, net.requests, react.commits refused: ${nosdk}`);
  expect(text.split(nosdk)).toHaveLength(2);
  expect(text).toContain('    mark.home          refused: NoMarker: no home mark');
});
