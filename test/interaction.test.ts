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
  type Move,
  bounded,
  tapDowns,
  touchDowns,
} from '../src/interaction.ts';
import { parseInputTrace } from '../src/perfetto.ts';
import {
  decodeTimed,
  ffmpegPath,
  ffprobePath,
  grayFilter,
  pixels,
  presentationTimes,
  resample,
  within,
} from '../src/visual.ts';
import { get } from '../src/util.ts';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  // Begun after the confirmed frame began but before it was shown, it could still have been shown first.
  const between: Change[] = [
    { begun: 120, shown: 140 },
    { begun: 130, shown: 135, unverified: true },
  ];
  expect(refusal(() => responses([{ at: 100, until: 1000 }], between))).toBe('UnknownPresent');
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

const taps = (...spans: [number, number][]): Input[] => spans.map(([start, done]) => ({ start, done }));

test("a tap's touch-down is the first of exactly two touches in its span, which ends 50 ms after it returned", () => {
  // The second tap's down and up are logged 20 and 30 ms after AXe returned.
  expect(touchDowns([940, 948, 3020, 3030], taps([800, 1000], [2800, 3000]), 4000)).toEqual([
    { at: 940, until: 2800 },
    { at: 3020, until: 4000 },
  ]);
  expect(refusal(() => touchDowns([940, 948], taps([800, 1000], [2800, 3000]), 4000))).toBe('NoTouch');
  // A late up that falls into the next tap's span leaves one tap with one touch and the next with three.
  expect(refusal(() => touchDowns([950, 1100, 1110, 1120], taps([800, 1000], [1060, 1200]), 2000))).toBe(
    'UnpairedTouch',
  );
});

test('a touch between two spans refuses; touches outside the first and last span are not the run’s', () => {
  expect(refusal(() => touchDowns([940, 948, 1500, 3020, 3030], taps([800, 1000], [2800, 3000]), 4000))).toBe(
    'LateTouch',
  );
  // A touch in the untimed drain after the last span (or before the first) does not refuse a valid run.
  expect(touchDowns([700, 940, 948, 3600], taps([800, 1000]), 4000)).toEqual([{ at: 940, until: 4000 }]);
});

test('spans that overlap refuse instead of guessing whose touch is whose', () => {
  expect(refusal(() => touchDowns([970, 990, 1030, 1055], taps([800, 1000], [1000, 1070]), 2000))).toBe(
    'AmbiguousTouch',
  );
});

test('trace touch-downs inside the timed window pair with the taps sent, in order, or refuse', () => {
  expect(tapDowns([10, 30], taps([0, 1], [2, 3]), 0, 99)).toEqual([
    { at: 10, until: 30 },
    { at: 30, until: 99 },
  ]);
  expect(refusal(() => tapDowns([10], taps([0, 1], [2, 3]), 0, 99))).toBe('InputMismatch');
  // A touch before or after the window (the trace starts earlier and stops later) is not one of the run's taps.
  expect(tapDowns([5, 10, 30, 120], taps([0, 1], [2, 3]), 8, 99)).toEqual([
    { at: 10, until: 30 },
    { at: 30, until: 99 },
  ]);
});

test('a slow fade counts as a change once it has moved far enough, not on every frame', () => {
  const W = 72 * 156;
  const gray = (v: number) => new Uint8Array(W).fill(v);
  const frames = [gray(100), gray(103), gray(106), gray(109), gray(109), gray(10)];
  const changes = screenChanges(frames, [0, 16, 33, 50, 66, 83]);
  expect(changes.map((c) => c.shown)).toEqual([50, 83]);
});

test('a watched region is cut out of the full-size video before it is made small, so no pixel outside it counts', () => {
  // Scaling first would average pixels across the region's edge into the region's small pixels.
  expect(grayFilter([0, 1404, 720, 156])).toBe('crop=720:156:0:1404:exact=1,scale=72:156,format=gray');
  // Whole, in-bounds pixels: an odd edge stays odd; a region past the edge is cut at it.
  expect(pixels([0, 781 / 1560, 1, 20 / 1560], [720, 1560])).toEqual([0, 781, 720, 20]);
  expect(pixels([0.5, 0.9, 0.6, 0.2], [720, 1560])).toEqual([360, 1404, 360, 156]);
  expect(grayFilter()).toBe('scale=72:156,format=gray');
  // An ignored region, given on the whole screen, lands in the cut-out's own frame.
  expect(within([0, 0.5, 1, 0.5], [0.5, 0.75, 0.25, 0.25])).toEqual([0.5, 0.5, 0.25, 0.5]);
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
const f32 = (field: number, v: number) => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v);
  return [...varint(field * 8 + 5), ...b];
};
const str = (field: number, s: string) => msg(field, [...Buffer.from(s)]);
const packet = (...body: number[][]) => msg(1, ...body);
/** BOOTTIME, 5 s ahead of MONOTONIC: input events carry MONOTONIC times, frame packets BOOTTIME. */
const boot = (ms: number) => (ms + 5000) * 1e6;
/** The wall clock at MONOTONIC 0. */
const WALL = 1_800_000_000_000;

test('a Perfetto trace gives touch-downs and the app’s presented frames, in CLOCK_MONOTONIC ms', () => {
  const motion = (wrapper: 'old' | 'new', action: number, ms: number, id = ms, device = 3, xy = [540, 291]) => {
    const axis = (n: number, v: number) => msg(1, int(1, n), f32(2, v));
    const pointer = msg(9, axis(0, xy[0] ?? 0), axis(1, xy[1] ?? 0));
    const event = msg(1, int(1, id), int(2, ms * 1e6), int(3, 0x1002), int(4, action), int(5, device), pointer);
    return wrapper === 'old' ? packet(msg(106, event)) : packet(msg(112, msg(5, event)));
  };
  const dispatch = (id: number) => packet(msg(112, msg(5, msg(5, int(1, id), int(3, 281)))));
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
      dispatch(1500),
      // With an overlay up, the same touch logged again: its own id, never dispatched, position withheld. One tap.
      motion('old', 0, 1500, 7, 3, [0, 0]),
      // Two at one time where neither reached a window: both kept, for the taps' count to refuse.
      motion('old', 0, 1700, 9),
      motion('old', 0, 1700, 10),
      // Same time, one dispatched, but another device (or another position): not shown to be one touch, kept.
      motion('old', 0, 1800),
      dispatch(1800),
      motion('old', 0, 1800, 11, 4, [0, 0]),
      motion('old', 0, 1800, 12, 3, [100, 291]),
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
  expect(got.downs).toEqual([1000, 1500, 1700, 1700, 1800, 1800, 1800]);
  // So a run with one tap there is refused, not timed from either.
  expect(
    refusal(() =>
      tapDowns(
        got.downs.filter((t) => t === 1800),
        taps([1790, 1810]),
        1700,
        1900,
      ),
    ),
  ).toBe('InputMismatch');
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
  // Boot time runs 5 s ahead of monotonic here (5 s suspended): a touch on the recording's frame clock.
  expect(got.boottime).toBe(-5000);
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
  for (const other of [{ swipe: { from: [0.5, 0.8], to: [0.5, 0.2] } }, { maestro: 'flow.yaml' }, 'launch'])
    expect(() =>
      validate({ cases: { t: { run: [{ repeat: [tap, other], times: 2 }], primary: 'interaction.p50' } } }),
    ).toThrow('runs only taps, sleeps, waits, opens and shell steps');
});

test('a timed window records each tap with when its command began and returned', async () => {
  const device: Device = {
    platform: 'ios',
    id: 'sim',
    name: 'sim',
    os: 'test',
    isHostProcess: () => false,
    look: () => Promise.reject(new Error('unused')),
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
  await runSteps([{ tap: [0.5, 0.5] }, { sleep: '1ms' }, { tap: [0.5, 0.5] }], state);
  expect(inputs).toEqual([
    { start: 1, done: 2 },
    { start: 1, done: 2 },
  ]);
  // A reset between taps: its start bounds the tap before it, and it can address the device.
  const moves: Move[] = [];
  const before = Date.now();
  await runSteps([{ tap: [0.5, 0.5] }, { shell: 'test "$DOUBLETAKE_DEVICE" = sim' }, { tap: [0.5, 0.5] }], {
    ...state,
    inputs: [],
    moves,
  });
  expect(moves).toHaveLength(1);
  // Tied to the tap before it by order: one tap had been sent.
  expect(moves[0]?.after).toBe(1);
  expect(moves[0]?.at).toBeGreaterThanOrEqual(before);
});

test('frame times are each frame’s own PTS, refused when one is missing or goes back', () => {
  expect(presentationTimes('0.000000\n0.016667\n1.500000,\n')).toEqual([0, 16.667, 1500]);
  expect(refusal(() => presentationTimes('0.0\nN/A\n0.1\n'))).toBe('NoFrameTimes');
  expect(refusal(() => presentationTimes('0.0\n0.567\n0.550\n'))).toBe('FrameTimesOutOfOrder');
});

test('a variable-rate recording resamples to 60 fps by presentation time, each slot the frame then on screen', () => {
  const [a, b, c] = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
  const slots = resample({ frames: [a, b, c], times: [0, 40, 100] });
  expect(slots.map((f) => f[0])).toEqual([1, 1, 1, 2, 2, 2, 3]);
});

test('a final frame off the 60 fps grid is kept, so a late change is not read as a settled screen', () => {
  const [a, b, c] = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
  const slots = resample({ frames: [a, b, c], times: [0, 500, 2020] });
  // 2020 ms falls between slots 121 (2016.7 ms) and 122 (2033.3 ms): slot 122 holds the last frame.
  expect(slots).toHaveLength(123);
  expect(slots.at(-1)?.[0]).toBe(3);
  expect(slots.at(-2)?.[0]).toBe(2);
});

const tools = [ffmpegPath(), ffprobePath()].every((t) => spawnSync(t, ['-version']).status === 0);
test.skipIf(!tools)('a variable-rate H.264 clip with B-frames decodes at its frames’ presentation times', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubletake-vfr-'));
  try {
    const file = join(dir, 'vfr.mp4');
    // 30 frames, the second half shown 100 ms apart instead of 33: their PTS say so, whatever the decode order.
    const made = spawnSync(ffmpegPath(), [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=144x312:rate=30',
      '-frames:v',
      '30',
      '-vf',
      "setpts='if(lt(N,15),N/30,0.5+(N-15)*0.1)/TB'",
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-bf',
      '2',
      '-g',
      '12',
      '-video_track_timescale',
      '600',
      file,
    ]);
    if (made.status !== 0) return;
    const { frames, times } = await decodeTimed(file);
    expect(frames).toHaveLength(30);
    expect(Math.round(get(times, 14))).toBe(467);
    expect(Math.round(get(times, 15))).toBe(500);
    expect(Math.round(get(times, 29))).toBe(1900);
    expect(times.every((t, i) => i === 0 || t > get(times, i - 1))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!tools)('a change just outside the watched region never times a tap; one inside does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubletake-watch-'));
  try {
    const file = join(dir, 'watch.mp4');
    // 720×1560, 30 fps: a bar 10 px above the watched lower half from frame 10, a box inside it from frame 20.
    const made = spawnSync(ffmpegPath(), [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:size=720x1560:rate=30',
      '-frames:v',
      '30',
      '-vf',
      "drawbox=y=760:h=20:w=720:c=white:t=fill:enable='gte(n,10)',drawbox=y=1000:h=200:w=720:c=white:t=fill:enable='gte(n,20)'",
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      file,
    ]);
    if (made.status !== 0) return;
    const { frames, times } = await decodeTimed(file, [0, 0.5, 1, 0.5]);
    expect(screenChanges(frames, times).map((c) => Math.round(c.shown))).toEqual([667]);
    // A one-row line on row 780, watched from odd row 781 (20 rows): a crop rounded down to an even row takes it in.
    const line = join(dir, 'line.mp4');
    const drawn = spawnSync(ffmpegPath(), [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:size=720x1560:rate=30',
      '-frames:v',
      '20',
      '-vf',
      "drawbox=y=780:h=1:w=720:c=white:t=fill:enable='gte(n,10)'",
      '-c:v',
      'libx264',
      '-qp',
      '0',
      '-pix_fmt',
      'yuv420p',
      line,
    ]);
    if (drawn.status !== 0) return;
    const outside = await decodeTimed(line, [0, 781 / 1560, 1, 20 / 1560]);
    expect(screenChanges(outside.frames, outside.times)).toEqual([]);
    const inside = await decodeTimed(line, [0, 780 / 1560, 1, 20 / 1560]);
    expect(screenChanges(inside.frames, inside.times).map((c) => Math.round(c.shown))).toEqual([333]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a recording's open, timed at its frames' presentation times, answers at once", () => {
  // From a production app's card-detail round trip (iOS release build, iPhone 17 simulator), as decoded with the
  // DTS ignored: an open tapped 17 577 ms into the video, the next action 2 683 ms later. Decoded by DTS (1 087 ms
  // before each frame's PTS in that recording), the same open read 1 659 ms.
  const tap = { at: 17_577, until: 17_577 + 2683 };
  const pts = [17_615, 17_632, 17_648, 17_682, 17_735, 17_878, 17_895, 17_905, 18_048, 18_732, 18_747];
  expect(responses([tap], at(...pts))).toEqual([{ first: 38, settle: 471 }]);
});

test('a tap is answered only before the step after it, tied by order; a step read before its touch refuses', () => {
  const sent = [
    { at: 100, until: 2100 },
    { at: 2100, until: 4000 },
  ];
  // A back key (a shell step) after the first tap, at 1100 on the host; the taps' clock is the host's plus 5.
  expect(bounded(sent, [{ after: 1, at: 1095 }], (t) => t + 5)).toEqual([
    { at: 100, until: 1100 },
    { at: 2100, until: 4000 },
  ]);
  expect(bounded(sent, [])).toEqual(sent);
  // By order, not time: a step after the second tap never bounds the first.
  expect(bounded(sent, [{ after: 2, at: 3000 }])).toEqual([
    { at: 100, until: 2100 },
    { at: 2100, until: 3000 },
  ]);
  // A step whose start reads at or before its tap's touch-down (clocks apart): refused, not timed.
  expect(refusal(() => bounded(sent, [{ after: 1, at: 100 }]))).toBe('StepBeforeTouch');
});

test('a change at the cutoff itself does not answer the tap before it', () => {
  const tap = { at: 0, until: 100 };
  expect(refusal(() => responses([tap], [{ begun: 100, shown: 100 }]))).toBe('NoResponse');
  expect(responses([tap], [{ begun: 99, shown: 99 }])[0]?.first).toBe(99);
});
