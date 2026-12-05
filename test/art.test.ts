import { expect, test } from 'bun:test';
import { parseDexoptStatus } from '../src/android.ts';
import { compileWarnings } from '../src/experiment.ts';
import { card } from '../src/report.ts';
import type { Experiment } from '../src/store.ts';

// `pm art dump <pkg>` (API 36 emulator), as read after `--reset` and `-f -m speed-profile` on a build without a
// baseline profile (ids shortened); a second package follows.
const DUMP = `[dev.example.app]
  path: /data/app/~~wCB0V2==/dev.example.app-Jf_ctO==/base.apk
    arm64: [status=verify] [reason=cmdline] [primary-abi]
      [location is /data/dalvik-cache/arm64/data@app@~~wCB0V2==@dev.example.app-Jf_ctO==@base.apk@classes.dex]
[dev.example.other]
  path: /data/app/~~z==/dev.example.other-w==/base.apk
    arm64: [status=speed-profile] [reason=install] [primary-abi]
`;

test('ART status: the package section only, its filters joined when they differ', () => {
  expect(parseDexoptStatus(DUMP, 'dev.example.app')).toBe('verify');
  expect(parseDexoptStatus(DUMP, 'dev.example.other')).toBe('speed-profile');
  const split = `[dev.example.app]\n  path: base.apk\n    arm64: [status=speed] [reason=cmdline]\n  path: split_feature.apk\n    arm64: [status=verify] [reason=cmdline]\n`;
  expect(parseDexoptStatus(split, 'dev.example.app')).toBe('speed+verify');
  expect(parseDexoptStatus(DUMP, 'dev.example.missing')).toBeUndefined();
});

const plan = (read: Record<string, string[]>): Experiment['plan'] => ({
  pairs: 8,
  runs: 3,
  warmup_runs: 1,
  warmup_blocks: 1,
  order: 'ABBA',
  install: 'sequential',
  compile: { mode: 'speed-profile', read },
});

test('sides in different ART states are a warning, never hidden', () => {
  expect(compileWarnings(plan({ base: ['speed-profile'], head: ['speed-profile'] }))).toEqual([]);
  expect(compileWarnings(plan({ base: ['speed-profile'], head: ['verify'] }))[0]).toContain(
    'base speed-profile, head verify',
  );
  expect(compileWarnings({ ...plan({}), compile: undefined })).toEqual([]);
});

test('the method names the ART state and what each side read', () => {
  const e: Experiment = {
    schema: 'doubletake.experiment.v1',
    id: 'exp_art',
    kind: 'experiment',
    created: '2026-01-01T00:00:00Z',
    file: 'app.bench.ts',
    comparison: 'builds',
    device: { platform: 'android', name: 'emulator', os: '16', id: 'emulator-5554', host: '' },
    variants: [],
    plan: plan({ base: ['speed-profile'], head: ['speed-profile'] }),
    decided: false,
    series: [],
    checks: [],
    warnings: [],
  };
  expect(card(e)).toContain(
    '- ART: before each block, JIT profiles cleared and the app compiled `speed-profile` (base read speed-profile, head read speed-profile).',
  );
});
