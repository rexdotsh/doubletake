import { expect, test } from 'bun:test';
import {
  isEmulatorProcess,
  parseAmStart,
  parseGfxinfo,
  parseMeminfo,
  refreshPeriod,
  startTicks,
  verifiedStart,
} from '../src/android.ts';

test('am start -W', () => {
  const out =
    'Starting: Intent { cmp=dev.x/.MainActivity }\nStatus: ok\nLaunchState: COLD\nActivity: dev.x/.MainActivity\nTotalTime: 812\nWaitTime: 815\nComplete\n';
  expect(parseAmStart(out)).toEqual({ totalTime: 812, launchState: 'COLD' });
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

test("a process start counts only inside its launch window, from the package's one default process", () => {
  const launch = {
    pkg: 'dev.example.app',
    ticks: 22_071,
    hz: 100,
    window: { from: 220_600, to: 224_190 },
    processes: ['dev.example.app'],
  };
  expect(verifiedStart(launch)).toEqual({ bootStart: 220_710 });
  // A process forked before the launch (a pre-started zygote worker, an earlier run).
  expect(verifiedStart({ ...launch, ticks: 21_000 })).toEqual({
    startRefusal:
      'the process started -10600 ms from the launch command, outside its 3590 ms window (a process from before the launch)',
  });
  expect(verifiedStart({ ...launch, processes: ['dev.example.app', 'dev.example.app:ui'] })).toHaveProperty(
    'startRefusal',
  );
  expect(verifiedStart({ ...launch, processes: ['dev.example.app:ui'] })).toHaveProperty('startRefusal');
  expect(verifiedStart({ ...launch, ticks: undefined })).toHaveProperty('startRefusal');
});

const display = (...fps: number[]) =>
  `Display Devices: size=1\n  DisplayDeviceInfo{"Built-in Screen": uniqueId="local:1", 1080 x 2424, modeId 1, renderFrameRate ${fps[0]}, supportedModes [${fps.map((f, i) => `{id=${i + 1}, width=1080, height=2424, fps=${f}, vsync=${f}, synthetic=false, alternativeRefreshRates=[], supportedHdrTypes=[]}`).join(', ')}], colorMode 0, state ON}\n`;

test('the refresh period: one supported rate, or min and peak pinned to one; otherwise refused', () => {
  // The API 36 emulator: one 60 Hz mode.
  expect(refreshPeriod(display(60.000004), 'null', 'null')).toBeCloseTo(16.6667, 3);
  // A 60/120 Hz panel unpinned: a touch boost could switch it mid-run (every-other-refresh frames at 120 Hz would
  // look on time at 60), so no period.
  expect(refreshPeriod(display(60, 120), 'null', 'null')).toMatch(/supports 60, 120 Hz.*do not pin one/);
  expect(refreshPeriod(display(60, 120), '60', '120')).toMatch(/do not pin one/);
  expect(refreshPeriod(display(60, 120), '120.0', '120.0')).toBeCloseTo(8.3333, 3);
  expect(refreshPeriod(display(60, 120), '90', '90')).toMatch(/do not pin one/);
  expect(refreshPeriod('no displays', 'null', 'null')).toMatch(/lists no refresh rates/);
});
