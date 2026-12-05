import { expect, test } from 'bun:test';
import { validate } from '../src/bench.ts';
import type { Device, LogTap } from '../src/device.ts';
import { type ProbeSession, readProbe } from '../src/probe.ts';
import { runOnce } from '../src/run.ts';
import { sleep } from '../src/sh.ts';

// A device whose thread reader is slow (300 ms): declaring a thread metric must not move any other metric's edges.
function fake(onThreads: () => void) {
  const tap: LogTap = { events: [], waitFor: () => Promise.reject(new Error('none')), stop: async () => undefined };
  const device = {
    platform: 'android',
    id: 'fake',
    name: 'fake',
    os: 'fake',
    isHostProcess: () => false,
    look: () => Promise.reject(new Error('unused')),
    prepare: async () => undefined,
    appId: async () => 'app',
    install: async () => undefined,
    uninstall: async () => undefined,
    isInstalled: async () => true,
    terminate: async () => undefined,
    launch: async () => ({ t0: Date.now(), pid: 1 }),
    cpuMs: async () => 0,
    threads: async () => {
      onThreads();
      await sleep(300);
      return [{ tid: 1, name: 'app', ms: 5, main: true }];
    },
    memory: async () => ({}),
    logs: async () => tap,
    clockOffset: async () => 0,
    record: async () => ({ stop: async () => 'x.mp4' }),
    openUrl: async () => undefined,
    input: async () => undefined,
    frames: { reset: async () => undefined, read: async () => ({ total: 10, janky: 0, p90: 8 }) },
  } satisfies Device;
  return { device, tap };
}

const run = (device: Device, tap: LogTap, c: unknown) => {
  const parsed = validate({ cases: { a: c } }).cases.a;
  if (!parsed) throw new Error('no case');
  return runOnce({ device, appId: 'app', bench: { app: {}, cases: {} }, case: parsed, tap, offset: 0, dir: '.' });
};

test('a launch window ends before the thread read: a mark written during it stays out', async () => {
  const { device, tap } = fake(() => tap.events.push({ kind: 'mark', t: Date.now() + 100, name: 'late' }));
  const got = await run(device, tap, { launch: { hold: '0s' }, primary: 'cpu.ui', metrics: ['mark.late'] });
  expect(got.values['cpu.ui']).toBe(5);
  expect(got.refused['mark.late']).toStartWith('NoMarker');
});

test("thread reads stay outside the frame counters' span", async () => {
  const { device, tap } = fake(() => undefined);
  const got = await run(device, tap, { idle: '200ms', primary: 'frames.idle', metrics: ['cpu.ui'] });
  // 10 frames over the ~200 ms idle window; the two 300 ms reads inside the span would bring it under 15 fps.
  expect(got.values['frames.idle']).toBeGreaterThan(30);
  expect(got.values['cpu.ui']).toBe(0);
});

test("thread reads stay outside an aggregate probe's span", async () => {
  const { device, tap } = fake(() => undefined);
  let began = 0;
  const probe: ProbeSession = {
    begin: async () => void (began = Date.now()),
    // A bridge that counts from begin to read and says how long: the reads must not widen that past tolerance.
    read: async (window) => readProbe({ requests: 2, ms: Date.now() - began }, window),
    stop: async () => undefined,
  };
  const parsed = validate({
    probe: { cdp: 'http://localhost:8081' },
    cases: { a: { idle: '200ms', primary: 'probe.requests', metrics: ['cpu.ui'] } },
  }).cases.a;
  if (!parsed) throw new Error('no case');
  const got = await runOnce({
    device,
    appId: 'app',
    bench: { app: {}, cases: {} },
    case: parsed,
    tap,
    offset: 0,
    dir: '.',
    probe,
  });
  expect(got.refused['probe.requests']).toBeUndefined();
  expect(got.values['probe.requests']).toBe(2);
});

test('input knows a timed window from untimed setup, so Android never sends a timed tap through Maestro', async () => {
  const { device, tap } = fake(() => undefined);
  const calls: boolean[] = [];
  const recording: Device = {
    ...device,
    input: async (_app, _actions, _alerts, _sent, timed) => void calls.push(timed === true),
  };
  await run(recording, tap, {
    setup: ['launch', { tap: [0.5, 0.5] }],
    run: [{ tap: [0.5, 0.5] }],
    primary: 'run.duration',
  });
  expect(calls).toEqual([false, true]);
});

test("an unfilmed launch never asks for the process start's Activity Manager records", async () => {
  const { device, tap } = fake(() => undefined);
  const asked: (boolean | undefined)[] = [];
  const launching: Device = {
    ...device,
    launch: async (_app, origin) => {
      asked.push(origin);
      return { t0: Date.now(), pid: 1 };
    },
  };
  await run(launching, tap, { launch: { hold: '0s' }, primary: 'cpu.time' });
  expect(asked).toEqual([false]);
});
