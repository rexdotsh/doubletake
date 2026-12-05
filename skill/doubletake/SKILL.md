---
name: doubletake
description: A/B two builds of a React Native (or native) mobile app on the iOS Simulator or Android Emulator and get a verdict with an interval. Use when asked whether a branch made an app faster, lighter or less janky, to write a mobile bench file, or to put perf evidence in a PR.
---

# doubletake

doubletake runs two builds in alternating pairs and answers with a verdict (`faster`, `slower`, `same (±2%)`, `unclear`, `underpowered (~N pairs needed)`) and an interval. It refuses a metric it cannot measure; a refusal is an answer, never a zero.

## Did my change make it faster?

1. Build both sides as release builds of the same native code: a `.app` for the simulator (`xcodebuild … -configuration Release -sdk iphonesimulator`) or an `.apk`. Debug builds measure Metro and dev tooling, not the app.
2. Write or find a bench file (below). Check it on one build: `doubletake check perf/app.bench.ts --head after.app`.
3. `doubletake bench perf/app.bench.ts --base before.app --head after.app --labels main,branch`.
   - Read the ★ primary first. Secondaries say words only after it decided; `·` is descriptive.
   - `underpowered (~N pairs needed)` means more pairs or a quieter machine, not "no change".
   - Exit 5: some primary undecided. Exit 4: a primary was refused (read why). Exit 6: worse, with `--fail-on-regression`.
4. `doubletake report latest --format md` is the PR card; `--comment <pr>` posts it (with `--video <case>`'s side-by-side attached).

Never put a `check` value or a single launch in a results table: only `bench` verdicts.

## The machine

- Run one bench at a time per machine, and nothing heavy beside it (builds, other simulators, screen recording of something else). On a shared machine, wrap the bench in the host's lock (`flock … doubletake bench …`); doubletake refuses (exit 4) when other processes hold more than half the cores, and `--queue` sets how long it waits for quiet.
- A Mac over SSH: `--host "ssh mac" --host-init ". ~/env.sh"`; `host:<path>` for builds already there. Everything runs on the Mac; results come back.
- `doubletake status` lists simulators, emulators and tools.

## A bench file

```ts
export default {
  app: { ios: 'com.example.app', android: 'com.example.app' },
  cases: {
    'cold start': { launch: { until: 'mark:home' }, primary: 'launch.ttfd', metrics: ['cpu.time', 'memory.peak'] },
    'cold start, no SDK': { launch: { hold: '8s' }, primary: 'cpu.time', metrics: ['memory.peak'] },
    scroll: { setup: ['launch', { wait: 'mark:home' }], run: [{ scroll: 'down', times: 5 }], primary: 'js.stall' },
    idle: { setup: ['launch', { sleep: '5s' }], idle: '20s', primary: 'cpu.idle', metrics: ['net.requests'] },
  },
};
```

- One of `launch`, `run` or `idle` per case. `setup` is untimed; `run` is timed.
- Steps: `launch`, `terminate`, `{ open }`, `{ wait: 'mark:x' }`, `{ sleep }`, `{ tap }`, `{ swipe }`, `{ scroll }`, `{ maestro: 'flow.yaml' }`, `{ shell }`, `{ repeat: [steps], times }`. iOS taps and swipes go through AXe, Android ones through adb (milliseconds; they do not wait for the screen to settle, so add a `wait` or `sleep`). A tap is `[x, y]` (fractions, 0–1), `{ points: [x, y] }`, a label string, `{ label }` or `{ id }` (test ID), with `index` for one of several matches (0 first). Android element taps read the screen with `uiautomator dump` (~2 s, ~5x faster than Maestro on settled screens); animated screens refuse a timed element tap (`NoIdleScreen`) and fall back to Maestro (~11 s) only in setup. iOS system prompts: `open` accepts "Open in …?" itself; list other prompt buttons in the bench's `alerts`.
- Unknown keys and metrics fail with the nearest name.
- Tap latency: a run case that repeats a tap with a sleep after it (`{ repeat: [{ tap: [0.5, 0.2] }, { sleep: '1s' }], times: 20 }`) and declares `interaction.p50` (and `interaction.p95`, which needs 20 taps, and `interaction.settle`). Every tap must change the screen before the next one, or every tap metric is refused (`NoResponse`). iOS films every run; on iOS absolute values carry a small constant recorder-clock offset, so compare sides. Android needs API 35+.
- A screen survey is a `check` (one run per case): an idle case per screen for `cpu.idle` and `frames.idle` (anything animating at rest), a run case that repeats a round trip for `memory.growth`, and transition cases that declare `visual.flashes`, `visual.freeze` or `visual.jumps` (every run is filmed; `frames.long` counts stalls on Android).

## Picking a primary

- App without the SDK: `cpu.time` (the app's CPU from launch to a fixed hold; on a starved machine less work finishes in the hold, so it needs a quiet host as much as wall time does), `memory.peak`, `launch.visual` (needs a screen that stops moving; `ignore` regions otherwise), `cpu.idle`.
- With the SDK (`import { start, mark } from 'doubletake/sdk'`): `launch.ttfd` to a mark, `js.stall` for scrolls, `net.requests` (exact) for polling.
- Per screen, renders and requests: a bench `probe` (`{ cdp: '<metro url>' }` on a dev client, or a `bridge` the app exposes) and `probe.renders`, `probe.commits`, `probe.requests`, `probe.duplicates`, `probe.bytes` in run or idle cases; `report` lists the re-rendering components, duplicate requests and a waterfall.
- Scrolls and animations: `frames.hitch.ratio` (ms late per second, Apple's hitch ratio) on both platforms, with `frames.dropped` and `frames.hitch.worst`. Android reads it from a Perfetto FrameTimeline trace (API 33+); iOS needs `sdk/swift/Doubletake.swift` in the app (a React Native app too, `Doubletake.start()` from the AppDelegate).
- Android adds `launch.ttid` (`am start -W`) and `frames.janky` (`gfxinfo`).
- Is it JS or native? Declare `cpu.js`, `cpu.ui`, `cpu.gc` (and `cpu.render` on Android) beside `cpu.time`: per-thread CPU read at the run's edges, timed-safe, no SDK.

## Where does startup time go?

Give a launch case `timeline: true`. The platform's lines (`rn.start`, `js.load`, `js.run`, `first.frame`, `splash.removed`, `fully.drawn`; most on Android) and the app's marks become `mark.<name>` metrics, and the gaps between consecutive marks become `phase.<from>-><to>` metrics, compared like any other. Apps mark their start without the SDK by logging `[perf-mark] <name> <Date.now()>` (README: the marks protocol). `doubletake timeline latest` prints each launch, the median waterfall per side and each phase's A/B, and writes an SVG per case. A mark a launch did not write is reported missing, never filled in.

`doubletake open latest` writes one Perfetto trace of an experiment (`timeline.pftrace`, open at ui.perfetto.dev): blocks, runs with every value, marks, phases, taps and per-run CPU; on Android, the runs' own input and frame traces appended on the same clock.

## Why did it move?

`doubletake why <exp>` ranks what moved with each primary (host load, phases, the dominant thread, profile functions, renders and requests, other movers), each with its source record, then runnable next commands. A bench profiles every case whose primary moved (`--why off` to skip). Report its lines as co-movers with their numbers, never as proven causes.

## Limits

Simulators and emulators run on the Mac: compare builds, never quote absolute times as a phone's. On iOS, hitches come only from the Swift SDK (Instruments' hitches refuse the Simulator); the other `frames.*` are Android only. Cold starts are process-cold, not disk-cold.

## Agents and MCP

`doubletake look --platform ios|android` shows a screen (screenshot and accessibility tree) before you write a flow. `bench --detach` returns an experiment id at once; `progress <id>` follows it, `query <id> --metric m` gives every run's value or refusal, `report <id>` the verdicts. `doubletake mcp` serves the same commands as tools; there `bench` is always detached and JSON comes back as structuredContent.
