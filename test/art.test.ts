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

const split = (base: string, feature: string) =>
  `[dev.example.app]\n  path: /data/app/x/base.apk\n    arm64: [status=${base}] [reason=cmdline]\n  path: /data/app/x/split_feature.apk\n    arm64: [status=${feature}] [reason=cmdline]\nknown secondary dex files:\n  /data/user/0/dev.example.app/code_cache/x.dex\n    arm64: [status=run-from-apk]\n`;

test('a package or path named secondary is not the secondary-dex header', () => {
  const dump = `[dev.example.secondary]\n  path: /data/app/~~a==/dev.example.secondary-b==/base.apk\n    arm64: [status=speed-profile] [reason=cmdline] [primary-abi]\n`;
  expect(parseDexoptStatus(dump, 'dev.example.secondary')).toBe('speed-profile');
});

test('ART status: the package section only, its filters joined when they differ', () => {
  expect(parseDexoptStatus(DUMP, 'dev.example.app')).toBe('verify');
  expect(parseDexoptStatus(DUMP, 'dev.example.other')).toBe('speed-profile');
  expect(parseDexoptStatus(split('speed', 'verify'), 'dev.example.app')).toBe(
    'base.apk arm64 speed, split_feature.apk arm64 verify',
  );
  // Swapped between base and split: a different state, never the same set.
  expect(parseDexoptStatus(split('verify', 'speed'), 'dev.example.app')).toBe(
    'base.apk arm64 verify, split_feature.apk arm64 speed',
  );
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
