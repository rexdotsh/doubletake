# Findings on a production React Native app

Everything doubletake found on one production app between 12 November and 4 December 2026: an Expo app on Hermes with a ~24 MB JS bundle, crypto wallet, payments and identity-verification SDKs, and a heavy home feed. The [README](../README.md#on-a-production-app) has the short version; this page lists every result, with its interval, its cause and whether the fix shipped.

**How to read the numbers.** Nearly every run used an Android 16 emulator or an iOS 27.2 simulator on a shared Mac mini. Each result compares base with head on the same device in alternating pairs. Treat the absolute milliseconds and MiB as lab numbers, not phone numbers. Intervals are 95%. "Merged" means the fix shipped in the app; "open" means it did not.

## Summary

| #   | Finding                                                          | Platform    | Improvement                                                       | Fix                     |
| --- | ---------------------------------------------------------------- | ----------- | ----------------------------------------------------------------- | ----------------------- |
| S1  | Home's list waited 2.3 s for one API request after the splash    | Android emu | time to interactive Home 4.37 → 1.94 s, −61.8% [−64.7 … −59.2]    | merged                  |
| S2  | Home waited for the auth SDK before opening                      | Android emu | with S1: 4.16 → 1.61 s, −73.1% [−76.2 … −70.7]                    | merged                  |
| S3  | A stack of startup changes                                       | Android emu | `launch.ttid` 940 → 896 ms, −5.3% [−9.5 … −1.8]; end memory −7.4% | merged                  |
| S4  | The same kind of stack, iOS cold start                           | iOS sim     | CPU same, −0.8% [−1.9 … +0.6]; peak memory −7.9% [−11.0 … −4.6]   | merged                  |
| S5  | A web3 library bundled in two module formats                     | bundle      | −392 KiB (−1.6%), exact                                           | merged                  |
| S6  | Second copies of that library and a schema library               | bundle      | −1,012 KiB (−4.1%), 1,109 fewer modules                           | merged                  |
| S7  | Second copies of two crypto helper libraries                     | bundle      | −115 KiB (−0.5%); runtime no difference                           | merged                  |
| S8  | 32 translations inside the JS bundle (38% of it)                 | bundle      | −39.3% JS; cold start same                                        | open                    |
| I1  | Onboarding animated WebP looping forever                         | iOS sim     | `cpu.idle` 169 → 74 ms/s, −54.8% [−57.4 … −51.6]                  | merged                  |
| J1  | A banner's animated-SVG WebView keeps rendering on Home          | Android emu | hidden: idle CPU about −155 ms/s (−31%)                           | cause of J2             |
| J2  | …and under a full-screen modal that covers it                    | Android emu | 419 → 48 ms/s (−89%), 60 → 2.8 fps                                | merged                  |
| J3  | A marquee animating while off-screen                             | Android emu | idle Home same, −0.7% [−1.8 … +0.8]                               | merged (no idle win)    |
| J4  | Header avatar animating at 60 fps                                | Android emu | at 30 fps: −3.7% [−5.2 … −2.6]                                    | superseded              |
| J5  | Marquee edges drawn with a mask view                             | Android emu | overlay fades: −1.0% [−2.7 … +0.1], unclear                       | dropped                 |
| J6  | 14 screens drawing ~60 fps while untouched                       | Android emu | 25 of 30 screens near 0 fps five days later; Home still 60 fps    | partly, not attributed  |
| M1  | An identity SDK's `largeHeap` flag raised launch peak memory 27% | Android emu | peak −15% [−21 … −10], 570 → 499 MiB                              | merged                  |
| M2  | One screen keeps ~20 MiB per visit                               | Android emu | +1,045 MiB over 50 round trips (one run)                          | none                    |
| M3  | Smaller growth on three other round trips                        | Android emu | +23 to +36 MiB over 50 trips (one run each)                       | none                    |
| R1  | Profile fires 12 requests with an undefined id                   | Android emu | 14 requests, 11 duplicates in 10 s                                | none known              |
| R2  | Duplicate requests on every foreground and on Home               | Android emu | ×2 per foreground, ×3 on Home                                     | none known              |
| P1  | The banner WebView runs under the pack-opening animation         | Android emu | 43–54% of app CPU through the reveal                              | merged, not re-measured |
| N1  | Tab and push transitions freeze or flash                         | Android emu | longest still 1.1–3.2 s; one 67 ms black flash                    | merged, not re-measured |

Method findings (an A/A that set the noise floor, a busy host, mismatched build environments, 46 PR cards) are under [Method](#method-findings).

## Startup

### S1. Home's list waited for one request (merged)

- **Found by:** `doubletake timeline` with the app's own startup marks, 16 cold starts per side, signed in. Home was interactive at 4.6 s; 2.8 s of it (61%) was between the splash leaving and the list laying out, and extra marks put 2.31 s of that on one product-list request. Production tracing agreed: p50 1.7 s on iOS.
- **Before → after:** time to interactive Home 4.37 s → 1.94 s, **−61.8% [−64.7 … −59.2]**.
- **Fix:** show the list saved from the last launch while it refreshes. A server-side cache shipped too; doubletake didn't measure it.

### S2. Home waited for the auth SDK (merged)

- **Before → after**, S1 and S2 together vs main, 16 launches per side: 4.16 s → **1.61 s**; time to interactive Home **−73.1% [−76.2 … −70.7]**, splash gone −25% [−32 … −19].
- **Cause:** the splash faded only when the auth SDK reported ready, or after 5 s. On the iOS simulator that wait was 2.4 s; on Android the SDK was nearly ready anyway, so S2 adds 0.34 s there.
- **Gap:** the iOS gain was not re-measured.

### S3. A stack of startup changes (merged)

- **What:** pause polls on hidden screens, load translations on demand, defer two third-party SDKs, stop re-rasterizing gradients, load payment SDKs on first use, fetch the list during auth start, shorten the splash, bundle one module format.
- **Result** (8 pairs per case): cold start `launch.ttid` 940 → 896 ms, **−5.3% [−9.5 … −1.8]**, memory at the end −7.4% [−9.0 … −5.8]; idle Home peak memory −5.3% [−5.9 … −4.7]; scroll janky share −4.5% [−9.3 … −0.3], scroll CPU +3.6% [+0.8 … +6.4].
- **Note:** every primary (CPU) was underpowered. The decided rows above are secondaries.

### S4. iOS cold start of the same kind of stack (merged)

- 8 pairs under a host lock: CPU over the first 8 s **same (±2%)**, −0.8% [−1.9 … +0.6]; peak memory 157 → 144 MiB, **−7.9% [−11.0 … −4.6]**.
- Splash-to-Home time measured from video was faster (see [Adjacent](#adjacent-results-not-doubletake)).

### S5–S8. Bundle size, exact (`doubletake bundle`)

- **S5 (merged):** a web3 library resolved to its ESM build from the root import and to its CJS build from subpath imports, so both shipped. −392 KiB (−1.6%), 327 KiB of it that library.
- **S6 (merged):** S5's report listed what still shipped twice. Aligning the app to the version a payments SDK pins, and overriding a schema library to one version: **−1,012 KiB (−4.1%)**, 9,028 → 7,919 modules, Hermes bytecode −2.1%. The timed A/B was refused (busy host), so only bundle numbers are claimed.
- **S7 (merged):** two crypto helper libraries down to one version each: −115 KiB. The PR card found no runtime difference, as expected: 0.5% is below what the lab can resolve.
- **S8 (open):** translations were 9.4 MB, 38% of the bundle. Shipping them as assets: JS 23,512 → 14,269 KiB (**−39.3%**), Hermes −22.9%, OTA download −18.3%. Cold start **same** on iOS, and no difference on the Android card: a smaller download, not a faster launch.
- **Launch JS:** Metro `inlineRequires` A/B, 15 pairs: cold-start CPU 5,460 → 5,450 ms, same; peak memory −3%, undecided.

## Images

### I1. Onboarding animation looping forever (merged)

- **Found by:** `doubletake check` on the logged-out first screen: 10–15% of a core with nothing happening. Profiles put it in animated-WebP decoding on both platforms (iOS 966 ms per 15 s; Android 1.5 s per 15 s).
- **Before → after**, iOS simulator, idle 6–26 s after launch, 8 pairs: `cpu.idle` 169 → 74.2 ms/s, **−54.8% [−57.4 … −51.6]**; memory same.
- **Fix:** one byte, the WebP's loop count from 0 (forever) to 1.
- **Variants:** paused outright, ~25 ms/s (2 pairs); an H.264 video, −9% and −15% (1 pair each).

## JS thread and idle CPU

### J1. A banner WebView costs a third of idle Home

- **Found by:** `doubletake check --profile` (simpleperf) on idle Home: 510 ms/s and 60 fps with nothing moving. About a third of the samples were Chromium threads, and RenderThread spent 528 ms per 8 s drawing a WebView: a small animated SVG with CSS keyframes inside `react-native-webview`. WebViews were also ~18% of cold-start CPU.
- **Confirmed:** the same build with the banner hidden: 499 and 490 → 336 and 343 ms/s, about **−155 ms/s (−31%)**.

### J2. …including when covered (merged)

| Case, idle CPU over 15 s (4 pairs)             | base             | head             | Change   |
| ---------------------------------------------- | ---------------- | ---------------- | -------- |
| Detail screen, full-screen purchase modal open | 419 ms/s, 60 fps | 48 ms/s, 2.8 fps | **−89%** |
| Home, sidebar menu open                        | 504              | 346              | −32%     |
| Home, banner on screen (unchanged by design)   | 502              | 497              | −0.9%    |
| A stack screen pushed over Home                | 20               | 20               | 0%       |

- **Cause:** a native full-screen `Modal` covers the banner without detaching it, and the app's overlay count missed it. The first head left it at 417 ms/s, so the fix gained a `covered` prop. A pushed native-stack screen already detached it.
- **Cross-check with Perfetto:** 393 → 74 ms/s (−81%); the in-app Chromium and WebView renderer threads went to 0.

### J3. A marquee animating off-screen (merged, no idle win)

- **Found by:** idle Home drew ~60 fps untouched at about 0.64 of a core; a profile showed Reanimated frame callbacks committing the shadow tree.
- **Result:** gating the marquee to when it's visible: idle Home `cpu.idle` −0.7% [−1.8 … +0.8], **same (±2%)**, 8 pairs. The fix is right for hidden tabs and the background, but it doesn't move idle Home.

### J4. Header avatar at 30 fps (superseded)

- Idle Home, 8 pairs × 2 runs: `cpu.idle` 372 → 358 ms/s, **−3.7% [−5.2 … −2.6]**, `frames.p90` −10%. The PR card's A/A floor (±10% for idle) called the same change "within noise". Replaced by a pre-rendered loop.

### J5. Marquee edges without a mask view (dropped)

- `cpu.idle` 368 → 365 ms/s, −1.0% [−2.7 … +0.1], **unclear**. Not worth the change.

### J6. Screens drawing at rest (nightly crawl)

- A nightly `doubletake check` crawl of ~30 screens found 14 drawing ~60 fps untouched (up to 646 ms/s). Five days later, 25 of 30 were at 0–3 fps and 20–54 ms/s. The drop happened between two nights and is **not attributed** to one change. Home and four others still drew 60 fps; on Home a profile put it on a marquee, a pulsing live dot and the avatar.

## Memory

### M1. An identity SDK's `largeHeap` flag (merged with a store build)

- **Found by:** a `first launch memory` case, previous store build vs main, 8 pairs: peak RSS 490 → 621 MiB, **+27.4% [+23.7 … +31.3]**; time to first frame +6.4% [+0.9 … +10.7].
- **Cause:** native, not JS: hybrid builds (old native + new JS, and the reverse) proved it. A KYC SDK's Android manifest declares `android:largeHeap="true"`; the merger copied it onto the app and raised the heap limit from 192 to 576 MiB, so ART put off garbage collection during launch. Allocations didn't change, only when they were collected.
- **Fix:** a config plugin sets it back with `tools:replace`.
- **Before → after**, 8 pairs: peak **−15% [−21 … −10]** (570 → 499 MiB); memory at 12 s −7.8% [−13.4 … −4.4]; CPU +2.7% [+1.6 … +3.8] from earlier collections.
- **Ruled out by A/B:** lazy creation of the SDK's React Native package (+1.0% [−1.8 … +3.6]), a WebView dependency bump (+2.4% [−1.7 … +7.5]); compiler filter and APK signing made no difference.

### M2–M3. Round-trip growth (unconfirmed)

- 50 Home → screen → back round trips: one screen kept **+1,045 MiB** (~20 MiB a visit); three others +23 to +36 MiB. One run each; the large one never re-ran, and none has a fix yet.

## Requests

Counted by doubletake's app probe through an in-app bridge, in two runs that agree.

- **R1:** Profile sent 14 requests in 10 s, 11 of them duplicates, all to an `undefined` user id. On focus, the screen called `refetch()`, which ignores the query's `enabled` guard, before the user's id was known, and each failure retried three times.
- **R2:** one status request fired twice on every foreground (a manual AppState refetch on top of React Query's focus refetch); another fired three times on Home (retries of a failing refresh).
- **Render counts:** none. In release builds the bridge's hook was installed after React's renderer loaded, so it read 0 commits. doubletake now refuses render counts that arrive without a renderer.

## Pack opening and Rive

### P1. The banner WebView runs under the reveal

- One profiled purchase: the banner's WebView took ~300 ms/s (43% of app CPU) through the pack pick and tear prompt, and 225–275 ms/s (43–54%) through the card flip. The Rive tear animation used ~90 ms/s while waiting for a swipe.
- J2's fix covers the reveal overlays, but the reveal was **not re-measured**: each run costs a purchase.

## Navigation

### N1. Freezes and a flash on transitions

- Filmed transitions: the longest unchanged span was 1.1–3.2 s on 11 tab, push and back transitions, and one tab switch flashed black for 67 ms. A fix for the flash shipped but was **not re-measured**. `visual.freeze` can include a screen that's legitimately still, so treat it as a lead.

## Lists and sheets

- **Lists:** no finding. Home scroll read 0 janky frames on the emulator in every run.
- **Sheets:** see J2 (the purchase modal).

## Method findings

- **An A/A set the noise floor.** A docs-only PR with byte-identical bundles read cold-start CPU **+2.3% [+1.0 … +3.9]**, "worse". PR cards now print a decided change under the floor as "within noise": ±4% for cold start, ±8% for detail-screen and scroll CPU, ±10% for idle. A gradient fix's −3.0% [−5.5 … −1.0] fell under it.
- **A busy host.** The first bench ran beside an Xcode build (load 94 on 10 cores), and its pairs swung ±12%. That run is why doubletake samples other processes' CPU and refuses a bench; it then refused six attempts in a row on the shared Mac. A quiet mode that pauses every other simulator and emulator followed.
- **The same build environment on both sides.** Two builds made a day apart read −2.6% CPU and **+25% peak memory**; rebuilding the base the same hour gave same/same.
- **PR cards.** About 46 JS-only PR heads got a card (Android, four cases, 8 pairs each). **None flagged a regression.** About 93 were skipped: a stale merge base, bundled media, or a native change a JS swap can't carry.
- **Lab state.** For about a day after a new first-run modal shipped, the emulator sat on it, and every bench in that window measured the modal instead of Home. Check the screen before trusting a night.
- **Nightly trend.** Five nights of main against the previous night (two of them A/A) showed no drift. The drift test needs six nights.

## Adjacent results (not doubletake)

These were measured in the same lab with other tools. They're listed so nobody mistakes them for doubletake verdicts.

- Splash → Home from screen recordings (3 runs): Android 3.10 s → 1.80 s, iOS 5.10 s → 4.55 s, for the S4 stack.
- The onboarding animation as an H.264 video (Perfetto, 5 runs): 213 → 70 ms/s after it ends, but 249 → 622 ms/s while it plays, because the emulator decodes H.264 in software.
- A purchase sheet that re-rendered the whole screen: 4,544 → 1,288 renders, tap → usable 499 → 353 ms (React profiler).

## Gaps

1. iOS for S1–S3 was never re-measured.
2. The reveal (P1) and the transition flash (N1) have no after numbers.
3. The leaks (M2, M3) are single runs.
4. The launch time of S6 was refused by the busy-host guard and never re-run.
5. React render counts in release builds: none yet.
