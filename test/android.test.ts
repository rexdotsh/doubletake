import { expect, test } from 'bun:test';
import {
  isEmulatorProcess,
  parseAmStart,
  parseGfxinfo,
  parseMeminfo,
  refreshPeriod,
  startTicks,
  activityProcess,
  uidProcesses,
  verifiedStart,
} from '../src/android.ts';

test('am start -W', () => {
  const out =
    'Starting: Intent { cmp=dev.x/.MainActivity }\nStatus: ok\nLaunchState: COLD\nActivity: dev.x/.MainActivity\nTotalTime: 812\nWaitTime: 815\nComplete\n';
  expect(parseAmStart(out)).toEqual({ totalTime: 812, launchState: 'COLD', activity: 'dev.x/.MainActivity' });
});

test('gfxinfo', () => {
  const out =
    'Stats since: 123ns\nTotal frames rendered: 240\nJanky frames: 31 (12.92%)\n50th percentile: 9ms\n90th percentile: 21ms\n95th percentile: 27ms\n';
  expect(parseGfxinfo(out)).toEqual({ total: 240, janky: 31, p90: 21 });
});

test('meminfo totals', () => {
  const out = '            TOTAL PSS:   153600            TOTAL RSS:   256000       TOTAL SWAP PSS:       12\n';
  expect(parseMeminfo(out)).toEqual({ pss: 150, rss: 250 });
});

test('the emulator behind a serial: the console listener when known, else its -port or -ports', () => {
  const qemu = '/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd pixel -no-window';
  // Two portless emulators: only the one listening on the serial's console port is the device.
  expect(isEmulatorProcess(qemu, 100, 'emulator-5554', 100)).toBe(true);
  expect(isEmulatorProcess(qemu, 200, 'emulator-5554', 100)).toBe(false);
  // No listener known: a portless qemu is other load, a given port must match.
  expect(isEmulatorProcess(qemu, 100, 'emulator-5554')).toBe(false);
  expect(isEmulatorProcess(`${qemu} -port 5556`, 1, 'emulator-5556')).toBe(true);
  expect(isEmulatorProcess(`${qemu} -ports 5556,5557`, 1, 'emulator-5556')).toBe(true);
  expect(isEmulatorProcess(`${qemu} -ports 5556,5557`, 1, 'emulator-5554')).toBe(false);
  expect(isEmulatorProcess('/usr/bin/node app.js -port 5554', 1, 'emulator-5554')).toBe(false);
  expect(isEmulatorProcess(qemu, 1, 'R58M123', 1)).toBe(false);
});

test("a process's start: /proc/<pid>/stat field 22, after a name that may hold spaces", () => {
  const stat = '4242 (dev.example app) S 460 460 0 0 -1 4194624 9 0 0 0 150 30 0 0 20 0 30 0 12345 2400';
  expect(startTicks(stat, 4242)).toBe(12345);
  expect(startTicks(stat, 4243)).toBeUndefined();
  expect(startTicks('', 4242)).toBeUndefined();
});

test("a process start counts only inside its launch window, from the launched activity's process alone", () => {
  const app = { pid: 7655, name: 'dev.example.app' };
  const launch = {
    pkg: 'dev.example.app',
    ticks: 22_071,
    hz: 100,
    window: { from: 220_600, to: 224_190 },
    activity: { pid: 7655, uid: 10214 },
    processes: [app],
  };
  expect(verifiedStart(launch)).toEqual({ bootStart: 220_710 });
  // A process forked before the launch (a pre-started zygote worker, an earlier run).
  expect(verifiedStart({ ...launch, ticks: 21_000 })).toEqual({
    startRefusal:
      'the process started -10600 ms from the launch command, outside its 3590 ms window (a process from before the launch)',
  });
  // A second process of the uid, by any name (a `:ui` suffix or a global one).
  expect(verifiedStart({ ...launch, processes: [app, { pid: 7700, name: 'dev.example.ui' }] })).toHaveProperty(
    'startRefusal',
  );
  // The activity runs in another process than the one read.
  expect(verifiedStart({ ...launch, processes: [{ pid: 7700, name: 'dev.example.app:ui' }] })).toHaveProperty(
    'startRefusal',
  );
  expect(verifiedStart({ ...launch, activity: undefined })).toHaveProperty('startRefusal');
  expect(verifiedStart({ ...launch, ticks: undefined })).toHaveProperty('startRefusal');
});

const display = (fps: number[], { arr = 'false', supported = fps.join(', ') } = {}) =>
  `Display Devices: size=1\n  DisplayDeviceInfo{"Built-in Screen": uniqueId="local:1", 1080 x 2424, modeId 1, renderFrameRate ${fps[0]}, hasArrSupport ${arr}, supportedRefreshRates [${supported}], supportedModes [${fps.map((f, i) => `{id=${i + 1}, width=1080, height=2424, fps=${f}, vsync=${f}, synthetic=false, alternativeRefreshRates=[], supportedHdrTypes=[]}`).join(', ')}], colorMode 0, state ON}\n`;

test('the refresh period: one supported rate; multi-rate and adaptive displays refused, and unreadable fields', () => {
  // The API 36 emulator: one 60 Hz mode, no ARR, one supported rate.
  expect(refreshPeriod(display([60.000004]), 36)).toBeCloseTo(16.6667, 3);
  // A 60/120 Hz panel: a touch boost or a battery saver cap could change the period mid-run.
  expect(refreshPeriod(display([60, 120]), 36)).toMatch(/supports 60, 120 Hz: hitches need a single-rate display/);
  // The reviewer's record: one fps=120 mode, but Adaptive Refresh Rate and three supported rates.
  expect(refreshPeriod(display([120], { arr: 'true', supported: '60.0, 80.0, 120.0' }), 36)).toMatch(
    /Adaptive Refresh Rate/,
  );
  expect(refreshPeriod(display([120], { supported: '60.0, 80.0, 120.0' }), 36)).toMatch(
    /lists refresh rates 60, 80, 120/,
  );
  // Fields this API reports but the dump lacks: unreadable, refused.
  const bare = 'DisplayDeviceInfo{"Built-in Screen": supportedModes [{id=1, fps=60.0}], state ON}';
  expect(refreshPeriod(bare, 36)).toMatch(/did not say whether the display has Adaptive Refresh Rate/);
  expect(refreshPeriod(bare.replace('supportedModes', 'hasArrSupport false, supportedModes'), 36)).toMatch(
    /did not list/,
  );
  expect(refreshPeriod(bare, 33)).toBeCloseTo(16.6667, 3);
  expect(refreshPeriod('no displays', 36)).toMatch(/lists no refresh rates/);
});

// Lines of the whole `dumpsys activity activities` and `processes` output on an API 36 emulator (names shortened).
const RECORDS = [
  '    topResumedActivity=ActivityRecord{188742426 u0 dev.example.app/.MainActivity t325}',
  '    * Hist  #0: ActivityRecord{188742426 u0 dev.example.app/.MainActivity t325}',
  '      app=ProcessRecord{1d2aee6 10041:dev.example.app/u0a214}',
  '    * Hist  #0: ActivityRecord{89164872 u0 dev.example.other/.MainActivity t324}',
  '      app=ProcessRecord{9a1b2c3 9000:dev.example.other/u0a200}',
  '  ResumedActivity: ActivityRecord{188742426 u0 dev.example.app/.MainActivity t325}',
].join('\n');

test("the launched activity's process from Activity Manager's records, only when exactly one", () => {
  expect(activityProcess(RECORDS, 'dev.example.app/.MainActivity')).toEqual({ pid: 10041, uid: 10214 });
  expect(activityProcess(RECORDS, 'dev.example.app/.Other')).toBeUndefined();
  // An empty dump (grep matched nothing): no record, so the launch's origin is refused, never thrown.
  expect(activityProcess('', 'dev.example.app/.MainActivity')).toBeUndefined();
  const twice = `${RECORDS}\n    * Hist  #1: ActivityRecord{1 u0 dev.example.app/.MainActivity t326}\n      app=ProcessRecord{2 10050:dev.example.app/u0a214}`;
  expect(activityProcess(twice, 'dev.example.app/.MainActivity')).toBeUndefined();
  // A second record of the component that is detached (no process) still makes it ambiguous.
  const detached = `${RECORDS}\n    * Hist  #1: ActivityRecord{1 u0 dev.example.app/.MainActivity t326}`;
  expect(activityProcess(detached, 'dev.example.app/.MainActivity')).toBeUndefined();
});

test("every process of the app's uid, by any name", () => {
  const out = [
    '  *APP* UID 10214 ProcessRecord{1d2aee6 10041:dev.example.app/u0a214}',
    '  *APP* UID 10214 ProcessRecord{3e4f5a6 10077:dev.example.ui/u0a214}',
    '  *APP* UID 10185 ProcessRecord{bc3c41e 1072:dev.example.launcher/u0a185}',
  ].join('\n');
  expect(uidProcesses(out, 10214)).toEqual([
    { pid: 10041, name: 'dev.example.app' },
    { pid: 10077, name: 'dev.example.ui' },
  ]);
});
