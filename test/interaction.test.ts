import { expect, test } from 'bun:test';
import { validate } from '../src/bench.ts';
import { type Device, Refusal } from '../src/device.ts';
import { type FlowState, runSteps } from '../src/flow.ts';
import {
  type Change,
  type Input,
  interactionValues,
  percentile,
  responses,
  screenChanges,
  tapDowns,
  touchDowns,
} from '../src/interaction.ts';
import { parseInputTrace } from '../src/perfetto.ts';

const at = (...shown: number[]): Change[] => shown.map((t) => ({ begun: t, shown: t }));
const none = () => Promise.resolve();
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof Refusal) return error.validator;
    throw error;
  }
  throw new Error('expected a refusal');
};

test('the 95th percentile is a measured tap, by nearest rank', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
  expect(percentile(twenty, 0.95)).toBe(19);
  expect(percentile(twenty.toReversed(), 0.5)).toBe(10);
  expect(percentile([7], 0.95)).toBe(7);
});

test('a tap answers at its first change after the touch, and settles before the screen holds still', () => {
  const got = responses(
    [
      { at: 100, until: 1100 },
      { at: 1100, until: 2000 },
    ],
    at(90, 130, 150, 160, 1150, 1600),
  );
  expect(got).toEqual([
    { first: 30, settle: 60 },
    { first: 50, settle: 50 },
  ]);
});

test('a frame begun before the touch is not its answer, even when shown after it', () => {
  const frames = [
    { begun: 95, shown: 110 },
    { begun: 105, shown: 125 },
  ];
  expect(responses([{ at: 100, until: 1000 }], frames)).toEqual([{ first: 25, settle: 25 }]);
});

test('a frame whose present is unverified refuses the tap it could have answered', () => {
  const frames: Change[] = [
    { begun: 105, shown: 120, unverified: true },
    { begun: 120, shown: 140 },
  ];
  expect(refusal(() => responses([{ at: 100, until: 500 }], frames))).toBe('UnknownPresent');
  expect(responses([{ at: 110, until: 500 }], frames)).toEqual([{ first: 30, settle: 30 }]);
  // One after the first confirmed present keeps the first change and refuses only the settle.
  const late: Change[] = [
    { begun: 120, shown: 140 },
    { begun: 200, shown: 230, unverified: true },
  ];
  const kept = responses([{ at: 100, until: 1000 }], late);
  expect(kept).toEqual([{ first: 40, unknown: true }]);
  const values: Record<string, number> = {};
  const refused: Record<string, string> = {};
  interactionValues(kept, values, refused);
  expect(values['interaction.p50']).toBe(40);
  expect(refused['interaction.settle']).toStartWith('UnknownPresent');
});

test('a later action never answers a tap, and one still moving at its cutoff has no settle', () => {
  // A no-op tap at 100 followed by a swipe at 500 whose change shows at 600: refused, not timed at 500 ms.
  expect(refusal(() => responses([{ at: 100, until: 500 }], at(600)))).toBe('NoResponse');
  const moving = at(...Array.from({ length: 10 }, (_, i) => 120 + i * 100));
  expect(responses([{ at: 100, until: 1100 }], moving)).toEqual([{ first: 20, settle: undefined }]);
  // The status-bar redraw after the window must not settle or answer the last tap: changes past the cutoff are out.
  expect(responses([{ at: 100, until: 700 }], at(130, 900))).toEqual([{ first: 30, settle: 30 }]);
});

test('tap metrics refuse a short tail, no taps and an unsettled tap, and keep the rest', () => {
  const values: Record<string, number> = {};
  const refused: Record<string, string> = {};
  interactionValues([{ first: 30, settle: 60 }, { first: 50 }, { first: 40, settle: 40 }], values, refused);
  expect(values).toEqual({ 'interaction.n': 3, 'interaction.p50': 40 });
  expect(refused['interaction.p95']).toStartWith('TailTooShort: 3 taps');
  expect(refused['interaction.settle']).toStartWith('NotSettled: after tap 2');
  const tail: Record<string, number> = {};
  interactionValues(
    Array.from({ length: 20 }, (_, i) => ({ first: i + 1, settle: 100 })),
    tail,
    {},
  );
  expect(tail).toEqual({
    'interaction.n': 20,
    'interaction.p50': 10.5,
    'interaction.p95': 19,
    'interaction.settle': 100,
  });
  const empty: Record<string, string> = {};
  interactionValues([], {}, empty);
  expect(Object.keys(empty)).toHaveLength(4);
  expect(empty['interaction.p50']).toStartWith('NoTaps');
});

test("a tap's touch-down is the first touch the app logged while its command ran, or just after", () => {
  const inputs: Input[] = [
    { kind: 'tap', start: 800, done: 1000 },
    { kind: 'swipe', start: 1500, done: 2000 },
    { kind: 'tap', start: 2800, done: 3000 },
  ];
  // Tap: down and up. Swipe: down, moves, up. Tap: down and up logged 20 and 30 ms after AXe returned.
  const touches = [940, 948, 1700, 1750, 1800, 1950, 3020, 3030];
  expect(touchDowns(touches, inputs, 4000)).toEqual([
    { at: 940, until: 1500 },
    { at: 3020, until: 4000 },
  ]);
  expect(refusal(() => touchDowns([940, 948], inputs, 4000))).toBe('NoTouch');
});

test("a late touch-up never passes for the next tap's touch-down: a tap must own exactly a down and an up", () => {
  // A returns at 1000, B starts at 1040; A's up is logged at 1060, B's down and up at 1100 and 1110.
  const inputs: Input[] = [
    { kind: 'tap', start: 800, done: 1000 },
    { kind: 'tap', start: 1040, done: 1200 },
  ];
  expect(refusal(() => touchDowns([950, 1060, 1100, 1110], inputs, 2000))).toBe('UnpairedTouch');
});

test("a touch logged while no action's command ran refuses instead of pairing a late swipe-up with a tap", () => {
  // The swipe returns at 1000 and logs its up at 1060; the tap runs 1040–1200 with its down at 1100 and its up
  // logged late at 1300. 1060 and 1100 would pass as the tap's pair; 1300, outside every command, refuses.
  const inputs: Input[] = [
    { kind: 'swipe', start: 700, done: 1000 },
    { kind: 'tap', start: 1040, done: 1200 },
  ];
  expect(refusal(() => touchDowns([750, 900, 1060, 1100, 1300], inputs, 2000))).toBe('LateTouch');
});

test('any step that can move the screen ends the time a tap before it may be answered in', () => {
  const ios: Input[] = [
    { kind: 'tap', start: 800, done: 1000 },
    { kind: 'step', start: 1300, done: 1500 },
  ];
  expect(touchDowns([940, 948], ios, 4000)).toEqual([{ at: 940, until: 1300 }]);
  // Android: the next step's host start, on the trace's clock.
  const android: Input[] = [{ kind: 'tap' }, { kind: 'step', start: 1300, done: 1500 }, { kind: 'tap' }];
  expect(tapDowns([10, 30], android, 99, (t) => t - 1250)).toEqual([
    { at: 10, until: 50 },
    { at: 30, until: 99 },
  ]);
});

test('a touch that fits two back-to-back taps refuses instead of passing a touch-up off as a touch-down', () => {
  // Commands return at 1000 and 1070; the second began as the first returned. 1030 could be either tap's.
  const inputs: Input[] = [
    { kind: 'tap', start: 800, done: 1000 },
    { kind: 'tap', start: 1000, done: 1070 },
  ];
  expect(refusal(() => touchDowns([970, 990, 1030, 1055], inputs, 2000))).toBe('AmbiguousTouch');
});

test('trace touch-downs pair with the actions sent, in order, or refuse', () => {
  const inputs: Input[] = [{ kind: 'tap' }, { kind: 'swipe' }, { kind: 'tap' }];
  expect(tapDowns([10, 20, 30], inputs, 99, (t) => t)).toEqual([
    { at: 10, until: 20 },
    { at: 30, until: 99 },
  ]);
  expect(refusal(() => tapDowns([10, 20], inputs, 99, (t) => t))).toBe('InputMismatch');
});

test('a slow fade counts as a change once it has moved far enough, not on every frame', () => {
  const W = 72 * 156;
  const gray = (v: number) => new Uint8Array(W).fill(v);
  const frames = [gray(100), gray(103), gray(106), gray(109), gray(109), gray(10)];
  const changes = screenChanges(frames, [0, 16, 33, 50, 66, 83]);
  expect(changes.map((c) => c.shown)).toEqual([50, 83]);
});

// A minimal protobuf writer for synthetic traces.
const varint = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const int = (field: number, v: number) => [...varint(field * 8), ...varint(v)];
const msg = (field: number, ...body: number[][]) => {
  const bytes = body.flat();
  return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
};
const str = (field: number, s: string) => msg(field, [...Buffer.from(s)]);
const packet = (...body: number[][]) => msg(1, ...body);
/** BOOTTIME, 5 s ahead of MONOTONIC: input events carry MONOTONIC times, frame packets BOOTTIME. */
const boot = (ms: number) => (ms + 5000) * 1e6;
/** The wall clock at MONOTONIC 0. */
const WALL = 1_800_000_000_000;

test('a Perfetto trace gives touch-downs and the app’s presented frames, in CLOCK_MONOTONIC ms', () => {
  const motion = (wrapper: 'old' | 'new', action: number, ms: number) => {
    const event = msg(1, int(2, ms * 1e6), int(3, 0x1002), int(4, action));
    return wrapper === 'old' ? packet(msg(106, event)) : packet(msg(112, msg(5, event)));
  };
  // A surface frame ends when its buffer is ready; its display frame (by token) ends at the present.
  const frame = (cookie: number, pid: number, startMs: number, readyMs: number, token: number, present = 1) => [
    packet(
      int(8, boot(startMs)),
      msg(76, msg(4, int(1, cookie), int(3, token), int(4, pid), str(5, 'app#0'), int(6, present))),
    ),
    packet(int(8, boot(readyMs)), msg(76, msg(5, int(1, cookie)))),
  ];
  const display = (cookie: number, token: number, startMs: number, presentMs: number, present = 1) => [
    packet(int(8, boot(startMs)), msg(76, msg(2, int(1, cookie), int(2, token), int(3, 1), int(4, present)))),
    packet(int(8, boot(presentMs)), msg(76, msg(5, int(1, cookie)))),
  ];
  const trace = new Uint8Array(
    [
      packet(
        msg(6, msg(1, int(1, 6), int(2, boot(0))), msg(1, int(1, 3), int(2, 0)), msg(1, int(1, 1), int(2, WALL * 1e6))),
      ),
      motion('new', 0, 1000),
      motion('new', 1, 1010),
      motion('old', 0, 1500),
      motion('old', 2, 1550),
      motion('old', 1, 1600),
      ...frame(1, 42, 1020, 1030, 500),
      ...display(101, 500, 1025, 1048),
      ...frame(2, 7, 1020, 1030, 500),
      ...frame(3, 42, 1030, 1050, 501, 4),
      ...frame(4, 42, 1060, 1070, 502),
      ...display(102, 502, 1065, 1090),
      ...frame(5, 42, 1070, 1080, 503),
      ...display(103, 503, 1075, 1100, 4),
      ...frame(6, 42, 1080, 1090, 504),
      ...frame(7, 42, 1110, 1120, 505),
      ...display(105, 505, 1115, 1140, 5),
      // Frame 8's end packet is lost: its start alone is a frame of unknown present.
      packet(int(8, boot(1150)), msg(76, msg(4, int(1, 8), int(3, 506), int(4, 42), int(6, 1)))),
      ...display(106, 506, 1155, 1170),
    ].flat(),
  );
  const got = parseInputTrace(trace, 42);
  expect(got.downs).toEqual([1000, 1500]);
  // Frames 3 and 5 were dropped (never shown). Frame 6's display frame is missing and frame 7's present is
  // unknown: both are unverified.
  expect(got.frames).toEqual([
    { begun: 1020, shown: 1048 },
    { begun: 1080, shown: 1080, unverified: true },
    { begun: 1060, shown: 1090 },
    { begun: 1110, shown: 1140, unverified: true },
    { begun: 1150, shown: 1170, unverified: true },
  ]);
  expect(got.realtime).toBe(-WALL);
  expect(() => parseInputTrace(new Uint8Array(packet(int(8, 1))), 42)).toThrow('clock snapshot');
});

test('tap metrics need a run that taps, and p95 needs 20 taps', () => {
  const tap = { tap: [0.5, 0.2] };
  const ok = validate({
    cases: { t: { run: [{ repeat: [tap, { sleep: '600ms' }], times: 20 }], primary: 'interaction.p95' } },
  });
  expect(ok.cases.t?.primary).toBe('interaction.p95');
  expect(() =>
    validate({
      cases: { t: { run: [tap], primary: 'cpu.time', metrics: ['interaction.p50'] } },
    }),
  ).toThrow('needs an interaction.* primary');
  expect(() => validate({ cases: { t: { run: [{ repeat: [tap], times: 19 }], primary: 'interaction.p95' } } })).toThrow(
    'at least 20 taps',
  );
  expect(() => validate({ cases: { t: { idle: '5s', primary: 'interaction.p50' } } })).toThrow('run taps');
  expect(() => validate({ cases: { t: { run: [{ scroll: 'down' }], primary: 'interaction.p50' } } })).toThrow(
    'run taps',
  );
});

test('a timed window records every gesture and every step that can move the screen, in order', async () => {
  const device: Device = {
    platform: 'ios',
    id: 'sim',
    name: 'sim',
    os: 'test',
    isHostProcess: () => false,
    prepare: none,
    appId: () => Promise.resolve('app'),
    install: none,
    uninstall: none,
    isInstalled: () => Promise.resolve(true),
    terminate: none,
    launch: () => Promise.resolve({ t0: 0, pid: 1 }),
    cpuMs: () => Promise.resolve(0),
    threads: () => Promise.resolve([]),
    memory: () => Promise.resolve({}),
    logs: () => Promise.reject(new Error('unused')),
    clockOffset: () => Promise.resolve(0),
    record: () => Promise.reject(new Error('unused')),
    openUrl: none,
    input: (_app, actions, _alerts, sent) => {
      for (const _ of actions) sent?.(1, 2);
      return Promise.resolve();
    },
  };
  const inputs: Input[] = [];
  const state: FlowState = {
    device,
    appId: 'app',
    tap: { events: [], waitFor: () => Promise.reject(new Error('unused')), stop: none },
    dir: '.',
    since: 0,
    offset: 0,
    consumed: new Set(),
    inputs,
  };
  await runSteps(
    [{ tap: [0.5, 0.5] }, { sleep: '1ms' }, { open: 'app://b' }, { swipe: { from: [0.5, 0.8], to: [0.5, 0.2] } }],
    state,
  );
  expect(inputs.map((i) => i.kind)).toEqual(['tap', 'step', 'swipe']);
  expect(inputs.every((i) => i.start !== undefined && i.done !== undefined)).toBe(true);
});
