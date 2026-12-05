import { expect, test } from 'bun:test';
import { isEmulatorProcess, parseAmStart, parseGfxinfo, parseMeminfo } from '../src/android.ts';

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
