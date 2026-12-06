# doubletake

Compare two mobile builds with repeatable journeys, paired measurements, and evidence you can review. React Native first; native apps work through the same log lines today, and native measurement integrations (XCTest metrics, Macrobenchmark, Perfetto) are planned.

doubletake installs two builds on the iOS Simulator or the Android Emulator, runs them in alternating pairs, and gives a verdict with an interval instead of a single number from one launch. It is a runner and a referee, not a profiler: it tells you whether head beat base, by how much, and how sure it is.

Status: demonstrated on the iOS Simulator and the Android Emulator (the Compose sample, and a production React Native app on both). Timing needs a machine nothing else uses while the bench runs (see [Running it](#running-it)). `doubletake bundle`, the exact size of a Metro bundle by package, needs no device at all.

```
$ doubletake bench perf/app.bench.ts --base before.app --head after.app

cold start  ★ launch.ttfd  −19.3% [−21.4% … −17.9%]  faster  (8 pairs, decided at 8 pairs)
    before 1825 ms · after 1492 ms
    cpu.time              2345 ms → 1705 ms    −27.8% [−29.5% … −26.4%]       faster
    memory.peak          35.3 MiB → 38.9 MiB   +10.42% [+10.15% … +10.70%]    more
    js.stall               647 ms → 0.0 ms     −646 ms [−677 ms … −617 ms]    ·
```

That is the [sample app](examples/expo-sample) in this repo on an iPhone 17 simulator: the "before" bundle blocks the JS thread for 300 ms at startup and 4 ms per list row, so the known answer is about 350 ms; doubletake measured 333 ms after 8 pairs.

It is inspired by [strobe](https://github.com/anomalyco/strobe), which does this for web pages, Electron and desktop apps, and borrows its rules: one primary metric declared up front, paired blocks in alternating order, planned looks, refusals instead of made-up numbers, and an experiment record shaped like strobe's `result.json`.

## On a production app

doubletake was tried on a production React Native app (Expo, Hermes, a ~24 MB JS bundle, crypto wallet and payments SDKs, a heavy home feed), comparing main with a stack of startup changes:

- `doubletake bundle` gave the exact change: −0.4 MB (−1.6%), almost all of it one web3 library that had been bundled in two module formats, and listed the libraries still bundled at two or three versions (another ~1.6 MB).
- The first timed bench ran beside another Xcode build on the same Mac (load 94 on 10 cores): its pairs swung by ±12% and could not have been trusted. doubletake now samples the other processes' CPU once a second and refuses an experiment when they hold more than half the cores for 5 s during a block, which is what it did on every later attempt while that machine stayed shared.

- Aligning that library and a schema library to one version each cut another 1.0 MB (−4.1%), again exact.
- With the machine reserved by a host lock, and the bench's own app installs no longer counted as "other" load, the cold start decided at 8 pairs: CPU over the first 8 s **same (±2%)**, −0.8% [−1.9% … +0.6%]; peak memory 7.9% lower.
- An idle check on the logged-out first screen read 0.1–0.17 of a core with nothing happening: a full-screen animated WebP looping forever. Making it play once: `cpu.idle` −54.8% [−57.4% … −51.6%], decided at 8 pairs. A video copy of the same animation saved only 9–15%.

The lesson is the one strobe states first: a number you cannot defend is not a result. A refused bench on a busy machine is an answer.

Every result from that app, Android included, with intervals, causes and what shipped: [docs/production-app-findings.md](docs/production-app-findings.md).

## Install

```sh
bun add -d doubletake        # or npm i -D doubletake; the CLI runs on Node 22.18+ or Bun
```

The machine with the simulator or emulator needs Xcode (`xcrun simctl`) or the Android SDK (`adb`), plus `ffmpeg` for video, [AXe](https://github.com/cameroncooke/AXe) for taps and swipes on iOS (`brew install cameroncooke/axe/axe`), and [Maestro](https://maestro.mobile.dev) only for `maestro` steps and Android element taps on a screen that never goes idle. `doubletake status` says what it found.

## A bench file

```ts
// perf/app.bench.ts
export default {
  app: { ios: 'com.example.app', android: 'com.example.app' },
  cases: {
    'cold start': { launch: { until: 'mark:home' }, primary: 'launch.ttfd', metrics: ['cpu.time', 'memory.peak'] },
    'first paint': { launch: { visual: true }, primary: 'launch.visual' },
    'feed scroll': {
      setup: ['launch', { wait: 'mark:home' }],
      run: [{ scroll: 'down', times: 5 }],
      primary: 'js.stall',
    },
    idle: { setup: ['launch', { wait: 'mark:home' }], idle: '20s', primary: 'cpu.idle', metrics: ['net.requests'] },
  },
};
```

A case is one of:

- `launch`: terminate, cold launch, and time to the `until` mark (or record the screen with `visual: true`).
- `run`: untimed `setup` steps, then timed `run` steps.
- `idle`: untimed `setup`, then sit on the screen and measure CPU per second and requests: polling shows up here.

Any case can also set `runs` (measured runs per block), `bound` (the `same` band, `'2%'` by default) and `floor` (a noise floor, such as `'4%'`: see below).

Steps: `launch`, `terminate`, `{ open: url }` (deep link), `{ wait: 'mark:name' }`, `{ sleep: '2s' }`, `{ tap: … }`, `{ swipe: { from, to } }`, `{ scroll: 'down', times }`, `{ maestro: 'flow.yaml' }`, `{ shell: '…' }`, `{ repeat: [steps], times: 50 }` (a round trip, for `memory.growth`).

A tap takes a place or an element:

- `[0.5, 0.8]`: fractions of the screen, 0 to 1. `{ points: [200, 640] }`: points on iOS, dp on Android.
- `'Buy'` or `{ label: 'Buy' }`: the element with exactly that accessibility label (text on Android). `{ id: 'pack-card' }`: the element with that test ID.
- `index` picks one of several matches, from 0: `{ id: 'pack-card', index: 2 }`. It counts top to bottom, then left to right, on both platforms (Android's Maestro fallback counts in Maestro's order).

On iOS, an `open` step accepts the system's "Open in …?" prompt; it reads the screen until the prompt is answered or an app is in front (about half a second, 3 s at most), which counts in a timed run. Other system prompts (tracking, notifications) cover the app until answered: list the buttons to tap in the bench's `alerts`, such as `alerts: ['Ask App Not to Track', 'Allow']`, and doubletake answers them before each tap or swipe.

## In the app (optional)

```ts
// index.ts
import { start, mark } from 'doubletake/sdk';
start(); // late JS frames and finished requests, each written when it happens

// when the first screen has content
mark('home');
```

The SDK has no dependencies and no timers: each event is one log line written when it happens (`[doubletake] m <time> home`). Native apps can write the same lines with `os_log` or `android.util.Log` and get the same metrics.

## Renders and requests per screen (the app probe)

A case can read what the screen did inside the app over its window: React commits and the components each one rendered, and the requests it made, with duplicates, bytes and a waterfall. Name a transport in the bench and declare `probe.*` metrics in run or idle cases (one case per screen):

```ts
export default {
  app: { android: 'com.example.app' },
  // A dev client: doubletake injects the probe over Metro's inspector (CDP). Nothing to add to the app.
  probe: { cdp: 'http://localhost:8081' },
  cases: {
    'screen feed': {
      setup: ['launch', { wait: 'mark:home' }],
      run: [{ open: 'myapp://feed' }, { sleep: '5s' }],
      primary: 'probe.renders',
      metrics: ['probe.commits', 'probe.requests', 'probe.duplicates', 'probe.bytes'],
    },
  },
};
```

- **`cdp`** (dev clients, dev-mode JS): before each window doubletake finds the app's runtime in Metro's `/json/list` (exactly the bench's app id, on the device under test by the name Metro lists; a runtime without a device name, or two devices running it, are refused), injects the probe with `Runtime.evaluate` (it wraps the DevTools hook React already reports to), and reads the window after it. Component names are the source's.
- **`bridge`** (any build, release included): the app exposes a deep link that runs a script and answers in its log. The probe must be installed before React loads (`import { probe } from 'doubletake/sdk'; probe();` first in the entry file): React attaches to a DevTools hook only when it starts. The bridge's `begin` script calls `globalThis.__doubletake_probe__.begin()`, its `read` script answers with `globalThis.__doubletake_probe__.read(from, to)`. Release builds minify component names.

```ts
probe: {
  bridge: {
    link: 'myapp://debug?n={nonce}&c={script}', // {script} is URL-encoded
    reply: '[APP]', // the app logs `[APP] <nonce> <i>/<n> <json chunk>`, chunks of up to ~800 characters
    begin: 'probe begin',
    read: 'probe read {from} {to}', // the window, device clock (ms since the epoch)
    parse: (reply) => reply.result, // optional: where the counts are in the reply
  },
},
```

A reply with `ok: false` is a failure. The probe keeps every commit and request with its time, and `read(from, to)` counts only those inside the window, so the link's latency after the window is not counted. The counts are the probe's record (`schema: 'doubletake.probe.v1'`: `from`, `to`, `ms`, `renderers`, `commits`, `renders`, `mounts`, `components: [[name, renders, mounts]]`, `requests: [{ method, url, query, body, status, bytes, start, headers, end }]` with query and body as hashes and times in ms from `from`, `network`, `dropped`, `droppedCommits`), or an aggregate a simpler bridge can give: `{ ms, commits, renders, renderers, requests, duplicates, bytes, top: [{ key, count }] }` (`renderers` is the hook's attached renderers: without it the render counts are refused, since zero commits from a hook React never reached cannot be told from a screen that did not render); a field it lacks is refused (`NoProbe`), never zero. Counts are refused, never short: a record with unreadable request entries (`InvalidProbe`; entries without query and body fingerprints refuse duplicates, without a size bytes) or past its caps (`Overflow`: 2,000 requests, 5,000 commits), duplicates when a body could not be fingerprinted (`UnknownBody`), and everything when the app's span is off the window by more than 300 ms or 5% (`WindowOverrun`: an aggregate's `ms`, or a record read without `{from}` and `{to}`) or unknown (`NoWindow`).

What it sees and what it does not:

- A component render is a function, class, forwardRef or memo component that React rendered in a commit (React DevTools' rule: a mount, or `PerformedWork` on a fiber whose subtree was not bailed out of). Mounts are counted and shown apart: the re-render list is renders minus mounts.
- Requests are XMLHttpRequest, so `fetch` in React Native, started inside the window. Images and native SDKs' own requests are not seen. A duplicate repeats an earlier request in the window: same method, URL, query and body (text and byte bodies hashed, React Native's FormData by its parts; any other body is unknown). Bytes are Content-Length, else the body's UTF-8 size; a request still in flight at the window's end has none.
- The probe costs a walk of each commit's rendered fibers: timing metrics in a probe case read the app with it on. Opening a bridge's link before and after the window can wake the app (the bridge's log follower attaches once, before the first window); CDP does not.
- `report` adds a section per case: the counts, the components that re-rendered most, duplicate requests, and a request waterfall (in a bench, each side's run with the median renders, and the components whose renders changed most). The counts get verdicts as any metric (counts that every run read the same compare exactly).

## Launch timelines

Where do the seconds to the first screen go? Give a launch case `timeline: true`:

```ts
'startup': {
  launch: { until: 'mark:home_interactive', timeline: true, hold: '3s' },
  primary: 'mark.home_interactive',
  metrics: ['mark.i18n_ready', 'mark.assets_ready'], // declared marks a launch did not write are refused, by name
},
```

Each launch is then a list of marks, each timed from the launch:

- the platform's own lines: on Android with React Native's new architecture, `rn.start` (the React host starts creating its instance) and `js.load` (it starts loading the bundle); `js.run` (React Native's `Running "<app>"`, when the bundle has run and the root mounts), `first.frame` (Android: ActivityTaskManager's `Displayed`, the same moment as `launch.ttid`), `splash.removed` (Android 12+: the system splash window is removed) and `fully.drawn` (Android, when the app calls `reportFullyDrawn()`). The iOS origin is the process's exec; Android's is the intent, which the fork follows within a few ms;
- the app's marks: SDK marks and [perf marks](#the-marks-protocol).

A phase is the gap between two consecutive marks, in the order that launch wrote them: `phase.start->rn.start`, `phase.rn.start->js.load` and so on. Every `mark.<name>` and `phase.<from>-><to>` is a metric like any other: a case can make one its primary, and an A/B compares each with the same pairs, intervals and verdicts. A mark a launch did not write is missing from that launch; doubletake never fills it in. A declared phase a run did not have is refused with the reason: an endpoint it did not write (`NoMarker`), or endpoints that were reversed or had other marks between them (`NotAPhase`). `phase.*` metrics need `launch.timeline: true`.

```
$ doubletake timeline latest          # a production React Native app, signed in, on an Android emulator
startup: launch timeline (ms after the launch intent)

head · 16 launches
  launch   rn.start  js.load  js.run  i18n_ready  assets_ready  first.frame  splash.removed  app_ready  home_interactive
  1             353      462     573         663           759          896           1,349      1,803             4,361
  …
  median        348      448     561         644           736          876           1,328      1,803             4,646

head: median waterfall, 4,646 ms to the last mark
  phase                                at      ms  n
  start → rn.start                      0     348  16  ███
  rn.start → js.load                  348     103  16     █
  js.load → js.run                    448     112  16      █
  …
  app_ready → home_interactive      1,803   2,823  16                  ████████████████████████
SVG: ~/.doubletake/experiments/exp_…/timeline-startup.svg
```

`doubletake timeline [exp|latest]` prints each measured launch's marks (warm-ups left out), the median waterfall per side (each phase is two marks that were consecutive in a launch, in that direction: it starts at the median time of its first mark in those launches, lasts their median gap, and its `n` says how many launches had it; launches that wrote their marks in different orders are reported as such, never forced onto one path), the experiment's comparison of each phase and mark when it is an A/B, and which marks some launches missed. It writes one SVG per case: the median phases of each side as bars, then every launch as a strip. `--format json` gives the same per launch and per phase. A `check` works too: one launch per case.

### The marks protocol

Any app can mark its start without doubletake's SDK. Call `mark(name)` once per name; each call:

1. appends `{ name, epochMs }` to `globalThis.__PERF_MARKS__` (an array), with `epochMs` from `Date.now()`;
2. logs one line with `console.log`: `[perf-mark] <name> <epochMs>`.

Names are letters, digits, `_`, `.` and `-`. React Native writes `console.log` to logcat (tag `ReactNativeJS`) and to the unified log on iOS (subsystem `com.facebook.react.log`), in release builds too, which is where doubletake reads it; the line's own `epochMs` is the time, not the log's. A native app can log the same line. `__PERF_MARKS__` is for tools that read the JS runtime instead (a debugger on a development build).

`doubletake/marks` is that function, if you would rather not copy it (apps never need it):

```ts
import { mark } from 'doubletake/marks';
mark('home_interactive');
```

## Metrics

| Metric                                                | Where       | From                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch.ttid`                                         | Android     | `am start -W` TotalTime: the intent to the first frame                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `launch.ttfd`, `mark.<name>`                          | both, SDK   | the process start (iOS) or the launch intent (Android) to the mark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `phase.<from>-><to>`                                  | both        | a [launch timeline](#launch-timelines): one mark to the launch's next mark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `launch.visual`                                       | both        | a screen recording: the process start (iOS: from the host's process table; Android: the kernel's start time, on the frame clock screenrecord writes into its video from Android 14) to the frame after which the screen stays within 1% of its final image; refused without those clocks, never estimated                                                                                                                                                                                                                                                                                                                                                                                                |
| `interaction.p50`, `interaction.p95`, `interaction.n` | both        | each tap in `run`, touch-down to the first change: iOS the app's UIKit touch log to the recording's first differing frame; Android Perfetto input to the app's next presented frame (API 35+), or with the case's `watch: [x, y, w, h]` to the recording's first change inside that region (API 35+: Perfetto's input trace for the touch-downs, and screenrecord's frame clock from Android 14; both on the device's boot clock; an app that redraws on its own presents a frame right after any tap). p95 needs 20 taps (`TailTooShort`). Between taps, `open` and `shell` steps reset the screen untimed (a shell step gets `$DOUBLETAKE_DEVICE`); each tap is answered only before the step after it |
| `interaction.settle`                                  | both        | each tap, touch-down to its last change before the screen held still 300 ms (median)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `cpu.time`, `cpu.idle`                                | both        | the app process's CPU time over the run, or per second idle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cpu.js`, `cpu.ui`, `cpu.gc`, `cpu.render`            | both        | per-thread CPU time over the run, read at its edges: React Native's JS thread, the main thread, Hermes's background GC (`hades`), Android's `RenderThread`. A thread name doubletake does not know is refused (`NoThread`, with the app's busiest threads), never guessed; so is a role whose thread ended in the window (`ThreadEnded`)                                                                                                                                                                                                                                                                                                                                                                 |
| `memory.peak`, `memory.end`                           | both        | iOS `footprint` (phys_footprint and its peak); Android VmHWM and PSS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `frames.hitch.ratio`                                  | both        | Apple's hitch time ratio: ms that app frames were presented late per second. Android: Perfetto FrameTimeline (API 33+), each frame against its deadline; iOS: the Swift SDK's CADisplayLink (a main-thread proxy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `frames.dropped`, `frames.hitch.worst`                | both        | the display intervals frames were late by, and the longest single hitch (as `frames.hitch.ratio`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `frames.janky`, `frames.p90`                          | Android     | `dumpsys gfxinfo`, reset before the run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `frames.long`                                         | Android     | `dumpsys gfxinfo` histogram: frames of 100 ms or more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `frames.idle`                                         | Android     | frames drawn per second in an idle case: anything animating while nobody touches the screen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `memory.growth`                                       | both        | memory at the end of the window minus at its start; repeat a round trip in `run` to find a leak                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `visual.flashes`                                      | both        | a recording: near-white or near-black share up 25 points and back within 300 ms (whole frame, or a 4% edge strip it fills)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `visual.freeze`, `visual.jumps`                       | both        | a recording: the longest still stretch mid-transition, and changes after the screen held still 300 ms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `js.stall`, `js.frames.dropped`                       | both, SDK   | requestAnimationFrame frames that came late: a busy JS thread                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `net.requests`, `net.bytes`                           | both, SDK   | finished XMLHttpRequest/fetch requests and response bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `react.commits`, `react.render`                       | both, SDK   | React Profiler `onRender` (profiling builds only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `probe.commits`, `probe.renders`                      | both, probe | React commits and component renders in the window (the app probe: CDP or a bridge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `probe.requests`, `probe.duplicates`, `probe.bytes`   | both, probe | requests started in the window, repeats of an earlier one (method, URL, query, body), response bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Profiles

`--profile` answers "where did the time go?" next to "is head faster?". After a case's timed pairs it runs profiled pairs (6 by default, `--profile-pairs`), in the same alternating order, each block a discarded warm run and one profiled run, so profiling never touches a timed run. `--pairs 0 --profile` profiles only; `check --profile` profiles head once per case.

| Kind   | Where   | Recorded with                                                                                                                                                                                                                                                                                                                                          |
| ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| native | Android | `simpleperf record --app` (cpu-clock, 1 kHz, frame-pointer call chains, every thread); needs the build to be profileable from the shell (`<profileable android:shell="true"/>` in the manifest's `<application>`; the Compose sample does this); otherwise a rooted (userdebug) emulator with `adb root`. Java and Kotlin frames through an R8 mapping |
| native | iOS     | `/usr/bin/sample` on the simulator app's process by its pid (1 ms, every thread; stacks that end blocked in the kernel are left out; a cold launch is sampled from when the launch command returns). Instruments' Time Profiler is not used yet                                                                                                        |
| JS     | both    | Hermes's sampling profiler over CDP through Metro (`--metro <url>`, dev builds), or the app's own hook on a release build (below); symbolicated with the bundle's source map                                                                                                                                                                           |

A release build's Hermes has no inspector, so JS needs the app's help: declare a hook in the bench file, steps that start and stop the app's profiler (a deep link to a test-only handler that calls `HermesSamplingProfiler`, or [react-native-release-profiler](https://github.com/margelo/react-native-release-profiler)) and where it writes the profile:

```ts
profile: { js: { start: [{ open: 'myapp://profile/start' }], stop: [{ open: 'myapp://profile/stop' }], file: { android: 'cache/profiles/', ios: 'Library/Caches/profiles/' } } },
```

Source maps: `<build>.map` beside the build, or `--base-map`/`--head-map` (Metro's map, or Hermes's composed map; Metro's function maps name the functions). R8: `<build>.mapping.txt` or `--base-mapping`/`--head-mapping`. A Metro bundle's map comes from Metro.

What you get, per case and kind: top functions by self and total time, top modules (packages and app folders for JS, libraries for native) and threads, a self-contained flame graph SVG per side (`profiles/<case>/<kind>-<side>.svg`), the mean profile as a `.cpuprofile` for Chrome DevTools or speedscope, and the raw files of every run. With two sides, a diff per function and module: medians over the pairs, and a function is called slower or faster only when its per-pair differences agree as the verdicts demand (a bootstrap interval that clears zero, a signed-rank test below 5%, 6 pairs or more) and the change is at least 5 ms and 5%. That test is per row, not corrected across rows: a lone row is a lead to read in the flame graphs, not a verdict. The PR card lists the rows that moved.

## Why it moved

`doubletake why <exp>` lists what moved with each case's primary, from records the experiment already has, each fact with the record it came from, ranked by size in ms, then the commands that would tell more. It names co-movers, not causes.

| Rule                                | From                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `host-load`                         | `blocks.ndjson`: other processes used 1 core or more beside one side's timed blocks than the other's (first) |
| `phase`                             | a launch timeline's phases that moved, largest first                                                         |
| `dominant-thread`                   | the per-thread CPU metric (`cpu.js`, `cpu.ui`, `cpu.render`, `cpu.gc`) that moved most                       |
| `profile-<kind>`                    | the profile diff's functions called slower (or faster) in the primary's direction                            |
| `renders`, `duplicates`, `requests` | the probe's per-component renders and requests, when their metric moved                                      |
| `frames`, `mover`                   | any other secondary that moved (frames, taps, memory, requests)                                              |

Verdicts (declared metrics, host load, the probe) come first. Undeclared phases (only with 6+ pairs, their interval clear of zero and a signed-rank p under 5% split over the case's undeclared phases) and profile rows are listed apart as leads: each is tested alone, not corrected with the rest. Probe facts need both sides' counts; a component missing from a capped list is unknown, never 0. Next commands are rebuilt from the bench's recorded command line and folder (quoted, run from that folder; a `--host` run records the client's, so the re-run stages through the host again; older records say they cannot be exact). `--format json` gives `{ id, cases, refused }`.

A bench profiles a case after its pairs when its primary decided a direction (`--why auto`, the default; `--why off` profiles only with `--profile`), so `why` has a profile diff to read. Without one, the first next step is the exact `--pairs 0 --profile` command for that case; an underpowered primary gets the `--pairs` it needs, and uneven host load a rerun on a quiet machine.

## How a verdict is made

- Each side gets one discarded warm-up block, then pairs alternate base, head and head, base. A block installs the build (when both share a bundle id), does one discarded run, then 3 measured runs; the block's value is their median.
- Per pair: the log ratio head/base (or the difference for counts and zeros). The change is their mean, with a bootstrap interval (10,000 resamples, expanded percentile for small samples). A direction also needs the Wilcoxon signed-rank test to agree. In 2,000 simulated A/A experiments per row (fixed 6 to 20 pairs, normal and t3 noise at σ 3%) that gate brought false calls from up to 6.4% down to 2.6–4.3%; the sequential looks are simulated in the test suite too. This is checked by simulation, not proven: say so when you quote a borderline result.
- `--pairs auto` (the default) looks at 8, 12, 18, 26 and 40 pairs at 98.42% each (Pocock), and stops at the first verdict. Fewer than 6 pairs never decide.
- Verdicts: `faster`/`slower` (or `less`/`more`, `fewer`/`more`), `same (±2%)`, `within noise (±4%)` (with a `floor`), `unclear`, `underpowered (~N pairs needed)`. A count that every run read the same compares exactly.
- Declared secondaries get words only after the primary decided, at a Bonferroni level; the rest are descriptive (`·`).
- **Android: one ART state for both sides.** Before every block, after its install, doubletake clears the JIT profiles earlier blocks collected and compiles the app `speed-profile` (`cmd package compile`), so neither side runs code that background dexopt or an earlier block's profile compiled for it alone. `--compile verify|speed|none` declares another state. The card's method names the state each side read after compiling (`pm art dump`); sides that read different states get a warning. `speed-profile` compiles with the profiles ART has at compile time: a build whose baseline profile is not installed yet (ProfileInstaller writes it at run time) reads `verify`, and that difference is part of the comparison.
- **Run an A/A first.** Bench one build against itself, or two builds of the same source through your pipeline, and set the case's `floor` to what it moved. An interval inside ±floor then reads `within noise (±4%)`; a direction whose estimate is under the floor but whose interval reaches past it reads `unclear` and gets more pairs. The statistics compare the two sides, not their source code: whatever else differs between two builds (signing, packaging, install state) is in the comparison. In one A/A on an Android emulator (two builds with byte-identical JS bundles, cold-start CPU, 8 pairs), every pair read the second build 0–5% higher, in both orders (AB pairs +2.3%, BA pairs +2.25%), with no trend across pairs, and a Student t interval on the same pairs matched the bootstrap (+0.8% … +3.8%). That does not show where the difference came from; it shows a floor is needed.

## Commands

```
doubletake bench <file> --base <app> --head <app> [--case name] [--pairs auto|N] [--runs N] [--video case]
doubletake check <file> --head <app>                # each case once: does it work, what does it read?
doubletake bundle <js> <map> [<base js> <base map>]  # what a Metro bundle ships, by package; with a base, the change
doubletake report [exp|latest] [--format text|md|json] [--comment <pr> [--repo owner/name]]
doubletake timeline [exp|latest] [--case name] [--format text|json] [--out dir]  # launch timelines and SVGs
doubletake open [exp|latest] [--out file]           # one Perfetto trace of the experiment, for ui.perfetto.dev
doubletake why [exp|latest] [--case name] [--format text|json]  # what moved with each primary, and what to run next
doubletake status
doubletake look --platform ios|android [--device id] # a screenshot and the accessibility tree: what to tap
doubletake query [exp|latest] [--case name] [--metric name]  # every run's values and refusals, as JSON
doubletake progress <exp>                           # a --detach bench or check: running, done or failed
doubletake mcp                                      # the same commands as MCP tools (stdio)
```

A `check` records a case that fails (its error, refused on the primary) and goes on with the next, saving after every case.

Exit codes: 0 done, 1 error, 4 a primary or a whole case was refused (a busy host refuses that case; the next case still runs), 5 not every primary decided, 6 a primary got worse (with `--fail-on-regression`).

- `<app>` is a `.app` built for the simulator, an `.apk`, or `installed:<bundle id>`.
- `--host "ssh mac" --host-init ". ~/env.sh"` runs the whole bench on that machine: the CLI, the bench folder and the builds go over (builds once per content hash), the experiment comes back. Timestamps never cross SSH. `host:<path>` names a build already there.
- `DOUBLETAKE_PAUSE_CREDIT=<duration>` (environment): time a bench spends paused for the host's other work (`DOUBLETAKE_BETWEEN_PAIRS`) moves its `--deadline` out, up to this much in all (a pause may run into the credit left); the caller's own timeout must leave the room.
- `--deadline <duration>` (bench): finish within this from the start. No pair starts if the case's median pair length says it would end past it (after a pause, with room for the re-warm). A series cut short keeps its estimate, interval and needed pairs from all the pairs done, but no verdict (`deadline at N pairs: estimate only`): the clock depends on the measured times, so an unplanned stop isn't a planned look. A quiet-host wait that runs past the deadline cuts the series there too. Cases not started, or cut before 2 pairs, are listed as `incomplete` and the bench exits 5. No profile or film starts after a cut. Set it under any outer kill timeout so the verdict survives.
- `--queue <duration>`: how long the whole bench may wait for a quiet host (30 minutes by default).
- `DOUBLETAKE_BETWEEN_PAIRS="<shell command>"` (environment, on the host that runs the device): run between pairs, between cases, and before the profiles and the film, never inside a pair. It may block while other work uses the host, such as a lock queue letting queued builds run (output is logged as it comes; past 2 hours its process group is killed and the bench ends, as on a nonzero exit). After a pause of 10 s or more, both sides get fresh discarded warm-up blocks in the next pair's order, pairs after a pause and the other pairs alternate which side goes first each on their own, and the experiment records the pause (`pauses`). Profile pairs don't yield between each other. Exit 3 stops the bench there (the host needs it back, for example after a hold cap): the series keeps its estimate from the pairs done (no verdict, as at a deadline), and no further case, profile or film starts.
- `DOUBLETAKE_IGNORE_BACKGROUND=1` (environment, macOS host): processes at background QoS (priority 4, such as builds run under `taskpolicy -b`) don't count towards the busy limit. Enable it only where A/A runs with such a build beside them stay clean.
- `DOUBLETAKE_BUSY_BASELINE=<cores>` (environment, on the host that runs the device): at the start, once the host is quiet by the busy limit, doubletake samples 10 s, and that sample must pass the limit too. The steady background processes running then (emulators and macOS services, by pid) get credit up to their own load in it (`steady_load`). Quiet waits and blocks count everything else whole, plus those processes above their baseline, over the same 5-second windows. They wait or refuse when that passes `<cores>`, or when all other processes pass 90% of the host's cores. Steady background load no longer refuses a run that's narrowly over, while a build or bundler, which never gets credit, still does.
- `DOUBLETAKE_BUSY_LIMIT=<cores>` (environment, on the host that runs the device): how many cores other processes may use before a block waits or is refused (default half the cores). Raise it only where A/A runs (the same build on both sides) stay clean at that load.
- `--side-by-side` (iOS) installs both builds as copies under `<bundle id>.doubletakebase` and `.doubletakehead`, ad-hoc signed without entitlements; both copies are uninstalled first, so each experiment starts from empty containers, and no block reinstalls. Apps with extensions and benches with deep links are refused (both copies claim the same URL schemes).
- `--video <case>` films one more run per side after the pairs (never a timed one) and puts them side by side with a shared timer.
- `--profile` records profiles in extra pairs after the timed ones: see [Profiles](#profiles).
- `--why auto|off`: by default a case whose primary decided a direction gets the same profiled pairs after its pairs; see [Why it moved](#why-it-moved).
- `open` writes `timeline.pftrace` in the experiment: a track per block (case, pair, side) with the block, each run (every value it measured as an argument), its marks and the phases between them, each tap from touch-down to its first change and to settle, and `cpu.*` over each run as a share of one core. Android tap cases keep each run's Perfetto input and frame trace (`traces/`); `open` appends them, so the app's real frames and input events sit under doubletake's tracks on one clock (the device's wall clock, through the traces' clock snapshots). With `--profile` on Android, each profiled run's simpleperf samples are there too, as Perfetto CPU-profile samples on the app's threads (simpleperf records them on the device's wall clock, the timeline's), so a selection shows its flame graph. iOS `sample` profiles give a call tree without times and JS profiles are not placed yet: `open` says so and leaves them out. Runs from before `open` existed carry no times and are left out.
- `--detach` (bench, check) starts the run in the background and prints its experiment id; `progress <id>` says whether it is running, done or failed, with its last log lines and, once done, the record. The job's files live in `~/.doubletake/jobs/`.
- `look` writes a PNG and prints the accessibility tree (AXe `describe-ui` on iOS, in points; `uiautomator dump` on Android, in pixels), so an agent can see a screen and pick a tap target before writing a flow.
- `mcp` serves the same commands as tools. Tools that print JSON also return it as `structuredContent` (a list under `rows`), `look` returns its screenshot as an image, and `bench` runs detached: it returns `{ id, state: "running" }` at once, and `progress` follows it, so no client times out on a bench that takes minutes.
- `report --format md` is the PR card; `--comment <pr>` posts it with `gh pr comment`, attaching the video.

Experiments live in `~/.doubletake/experiments/<id>/`: `result.json` (strobe-shaped: `id`, `kind`, `variants`, `series[].primary` with `verdict_kind`, `lo`, `hi`, `needed_pairs`), `runs.ndjson` (every run, warm-ups included), `blocks.ndjson` (other processes' CPU during each measured block, failed ones included: mean and busiest 5 s, each with the three programs that used the most in it, in cores, and when the block started and ended), videos and Android input traces.

## Where it fits

- [Reassure](https://github.com/callstack/reassure) catches component render regressions in Jest; doubletake measures the whole app on a simulator. Use both.
- [Flashlight](https://github.com/bamlab/flashlight) scores Android app performance (RN or native) on a device; doubletake A/Bs two builds on iOS and Android with a verdict.
- [Jetpack Macrobenchmark](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-overview) and XCTest's [`XCTApplicationLaunchMetric`](https://developer.apple.com/documentation/xctest/xctapplicationlaunchmetric) are the platforms' own measurement harnesses, with compilation control and signposts. doubletake does not replace them; reading their raw iterations as a backend is planned.
- [strobe](https://github.com/anomalyco/strobe) is the same idea for web pages, Electron and desktop apps.

## Native apps

Swift and Kotlin apps get the same runs and verdicts: copy [`sdk/swift/Doubletake.swift`](sdk/swift/Doubletake.swift) (marks and hitches) or [`sdk/kotlin/Doubletake.kt`](sdk/kotlin/Doubletake.kt) (marks) into the app, or use the metrics that need no SDK. [`examples/swiftui-sample`](examples/swiftui-sample) builds a SwiftUI app without an Xcode project and benches it:

```
cold start  ★ launch.ttfd  −17.4% [−17.9% … −16.9%]  faster  (8 pairs, decided at 8 pairs)
    slow 1939 ms · fast 1602 ms
    cpu.time              2883 ms → 2550 ms    −11.57% [−11.99% … −11.01%]    faster
```

The "slow" build blocks the main thread for 300 ms before showing content, plus 4 ms each time a row's body is evaluated; the measured launch-time reduction is 337 ms (iPhone 17 simulator, marks from `sdk/swift`). The [Jetpack Compose sample](examples/compose-sample), on the Android Emulator with marks from `sdk/kotlin`:

```
cold start  ★ launch.ttfd  −80.5% [−81.4% … −79.3%]  faster  (8 pairs, decided at 8 pairs)
    slow 442 ms · fast 85.0 ms
    cpu.time               400 ms → 60.0 ms    −84.0% [−85.1% … −82.5%]       faster
```

Its scroll case did not decide (`frames.janky` 6 → 6 per 4 flings, underpowered): the slow rows' 4 ms did not turn into janky frames there. What both samples measure, and what a mark times: [docs/native.md](docs/native.md). What is planned (build from source, Macrobenchmark and XCTest metrics as backends, Perfetto and Instruments for attribution): [docs/native.md](docs/native.md).

## Running it

Timed results are only as good as the machine is quiet. doubletake measures the other processes' CPU once a second and refuses a bench rather than report a number taken next to a build. On a shared machine, reserve it for the whole bench by wrapping the command in the host's own lock, for example `flock /tmp/mac.lock doubletake bench …`, and have builds and other benches take the same lock. `--queue 2h` lets a bench wait longer for a quiet host before it gives up (exit 4).

## What it can't do

- **Android is newer.** Its first full bench was an A/A of a production React Native app (Expo, Hermes, release APK, logged out) on an API 36 emulator on an M5 Pro, 8 pairs per case, one APK on both sides: no case called a difference. Cold start `launch.ttid` +4% [−1% … +10%], idle `cpu.idle` −0.5% [−4.1% … +3.1%], a point tap's `interaction.p50` −1% [−9% … +4%], all underpowered, with secondaries within ±1% where they were steady (`cpu.time`, `cpu.render`, `memory.peak`). Most numbers above are from the iOS Simulator.

- **A busy host.** doubletake reads every other process's CPU time once a second (its own processes and the device's simulator or emulator excluded). Before a block it waits up to 30 minutes for them to use under half the cores; when they hold more than half the cores for 5 s during a block, the experiment is refused (a rerun of one side would give it launches its pair-mate never had). Processes that start and end within one second are not seen: run one bench per machine and nothing heavy beside it.

- **Simulators and emulators are not phones.** They run on the Mac's CPU and GPU, without thermal limits or a phone's storage. Use them to compare two builds on the same machine, never to quote absolute launch times.
- **Android hitches: single-rate displays only (the emulator).** Lateness counts in the display's refresh period, so `frames.hitch.*` are refused (`NoRefresh`) on any display that supports more than one refresh rate, until the period in effect can be verified through a run.
- **iOS UI frames.** Hitches come from the app: copy [`sdk/swift/Doubletake.swift`](sdk/swift/Doubletake.swift) in (a React Native app too, calling `Doubletake.start()` from its AppDelegate: JS cannot see native frames). Its CADisplayLink sees main-thread hitches, not render-server ones, and counts a main-thread stall even when nothing was animating, where Android draws no frame to be late. Instruments' Animation Hitches refuses the Simulator ("Hitches is not supported on this platform", Xcode 27.2). The other `frames.*` are Android only.
- **Cold starts are process-cold, not disk-cold.** Neither simctl nor an unrooted emulator can drop the OS file cache.
- **JS hotspots in release builds.** Hermes's sampling profiler is not reachable from outside a release build: profile a dev build through Metro, or give the bench the app's own profiler hook (see [Profiles](#profiles)).
- **Input does not wait for the screen to settle.** iOS taps and swipes go through [AXe](https://github.com/cameroncooke/AXe) and Android ones through `adb input`, in milliseconds each, and return when the gesture ends: follow them with a `wait` (a mark) or a `sleep` where the run must include what they start. An element tap waits up to 10 s for its element. On Android it reads the screen with `uiautomator dump` and taps with `adb input`: about 2 s on an API 36 emulator against 11–16 s for a Maestro tap, so ~5x faster on settled screens. uiautomator only reads an idle screen, so animated screens fall back to Maestro: inside a timed `run`, element taps go through adb only: a screen uiautomator cannot read refuses the case (`NoIdleScreen`), since Maestro's start-up would be timed. In untimed steps, a dump still waiting for an idle screen after 3 s is stopped and the tap goes through Maestro (and the app's later untimed element taps, until it is launched again); several matches there are Maestro's to pick, so give those taps an unambiguous label or id. Matching is AXe's: several matches without `index` fail, an Android resource id also matches by its name alone (`title` for `android:id/title`), a node off the screen never matches, and an indexed tap never falls back to Maestro (whose order differs); with `alerts`, each iOS input batch first reads the accessibility tree (a fraction of a second).
- **Shared CI runners.** Timing verdicts need a machine that runs one bench at a time.

## License

MIT
