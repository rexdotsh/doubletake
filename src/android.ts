import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Element, find } from './axe.ts';
import { type Device, type Point, type Recording, Refusal, type Target, isPoint, logTap } from './device.ts';
import { parseSdkLine } from './events.ts';
import { maestroCommands, maestroInline } from './maestro.ts';
import { frameClock } from './mp4.ts';
import { parseInputTrace, traceConfig } from './perfetto.ts';
import { run, sleep, stop, stream } from './sh.ts';
import { parseTaskStats } from './threads.ts';
import { androidMark, logcatLine } from './timeline.ts';

type Adb = (...args: string[]) => Promise<string>;

async function serials(): Promise<string[]> {
  const out = (await run('adb', ['devices'])).stdout;
  return out
    .split('\n')
    .slice(1)
    .filter((l) => l.endsWith('\tdevice'))
    .map((l) => l.split('\t')[0] ?? '');
}

async function aapt2(): Promise<string | undefined> {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) return undefined;
  const versions = (await readdir(join(sdk, 'build-tools')).catch((): string[] => [])).toSorted();
  const latest = versions.at(-1);
  return latest ? join(sdk, 'build-tools', latest, 'aapt2') : undefined;
}

/** Parses `am start -W` output: TotalTime is the launch to the first frame. */
export function parseAmStart(out: string): { totalTime?: number; launchState?: string; activity?: string } {
  const total = /TotalTime:\s*(\d+)/.exec(out)?.[1];
  return {
    totalTime: total ? Number(total) : undefined,
    launchState: /LaunchState:\s*(\w+)/.exec(out)?.[1],
    activity: /^Activity:\s*(\S+)/m.exec(out)?.[1],
  };
}

const attr = (node: string, name: string) =>
  (new RegExp(`\\s${name}="([^"]*)"`).exec(node)?.[1] ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

/** `uiautomator dump`'s nodes as elements: class, text (else content-desc), resource-id, bounds in pixels. */
export function parseUiDump(xml: string): Element[] {
  const elements: Element[] = [];
  const parents: number[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)(\/?)>|<\/node>/g)) {
    if (m[0] === '</node>') {
      parents.pop();
      continue;
    }
    const node = m[1] ?? '';
    const [x1, y1, x2, y2] = (/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr(node, 'bounds'))?.slice(1) ?? []).map(Number);
    const parent = parents.at(-1);
    elements.push({
      type: attr(node, 'class').split('.').at(-1) ?? '',
      label: attr(node, 'text') || attr(node, 'content-desc'),
      ...(attr(node, 'text') && attr(node, 'content-desc') && { alt: attr(node, 'content-desc') }),
      id: attr(node, 'resource-id'),
      frame: { x: x1 ?? 0, y: y1 ?? 0, w: (x2 ?? 0) - (x1 ?? 0), h: (y2 ?? 0) - (y1 ?? 0) },
      prompt: false,
      parent,
    });
    if (m[2] !== '/') parents.push(elements.length - 1);
  }
  return elements;
}

/** The whole XML document in a dump's output; undefined when there is none (the screen never went idle). */
export function dumpXml(out: string): string | undefined {
  const from = out.indexOf('<?xml');
  const to = out.lastIndexOf('</hierarchy>');
  return from >= 0 && to > from ? out.slice(from, to + '</hierarchy>'.length) : undefined;
}

/** Frames in histogram buckets at or above this count as long. */
const LONG_FRAME_MS = 100;

/** Parses `dumpsys gfxinfo <package>`; `long` is undefined without a histogram line. */
export function parseGfxinfo(out: string): { total: number; janky: number; p90: number; long?: number } {
  const num = (re: RegExp) => Number(re.exec(out)?.[1] ?? Number.NaN);
  const histogram = /^\s*HISTOGRAM:(.*)$/m.exec(out)?.[1];
  const buckets = [...(histogram ?? '').matchAll(/(\d+)ms=(\d+)/g)];
  return {
    total: num(/Total frames rendered:\s*(\d+)/),
    janky: num(/Janky frames:\s*(\d+)/),
    p90: num(/90th percentile:\s*(\d+)ms/),
    long: histogram
      ? buckets.filter((b) => Number(b[1]) >= LONG_FRAME_MS).reduce((n, b) => n + Number(b[2]), 0)
      : undefined,
  };
}

// The API levels whose `dumpsys display` reports these fields: a missing field there is unreadable, not absent.
const ARR_API = 36;
const REFRESH_RATES_API = 34;
const toHz = (v: string) => Math.round(Number(v) * 100) / 100;

/**
 * The default display's refresh period (ms), when it cannot change during a run: the display supports exactly one
 * refresh rate (the emulator). A multi-rate display is refused: a mode switch (a touch boost, a battery saver cap) or
 * Adaptive Refresh Rate within one mode would change the period mid-run, and no trace says when.
 */
export function refreshPeriod(display: string, api: number): number | string {
  // The first display's info line lists every mode it supports, each with its fps.
  const info = /DisplayDeviceInfo\{[^\n]*/.exec(display)?.[0] ?? '';
  const rates = [...new Set([...info.matchAll(/\bfps=([\d.]+)/g)].map((m) => toHz(m[1] ?? '')))];
  const [only] = rates;
  if (!only) return 'the display lists no refresh rates (dumpsys display)';
  if (rates.length > 1)
    return `the display supports ${rates.join(', ')} Hz: hitches need a single-rate display until the period in effect can be verified`;
  const arr = /\bhasArrSupport (true|false)\b/.exec(info)?.[1];
  if (arr === 'true') return 'the display has Adaptive Refresh Rate: its period can change within one mode';
  if (arr === undefined && api >= ARR_API)
    return `dumpsys display did not say whether the display has Adaptive Refresh Rate (API ${api})`;
  const listed = /\bsupportedRefreshRates \[([^\]]*)\]/.exec(info)?.[1];
  const supported = new Set(
    (listed ?? '')
      .split(',')
      .filter((v) => v.trim())
      .map(toHz),
  );
  if (supported.size > 1)
    return `the display lists refresh rates ${[...supported].join(', ')} Hz: hitches need a single-rate display`;
  if (listed === undefined && api >= REFRESH_RATES_API)
    return `dumpsys display did not list the display's supported refresh rates (API ${api})`;
  return 1000 / only;
}

/** Parses `dumpsys meminfo <pid>`: TOTAL PSS and TOTAL RSS in KB, as MiB. */
export function parseMeminfo(out: string): { pss?: number; rss?: number } {
  const kb = (re: RegExp) => {
    const v = re.exec(out)?.[1];
    return v ? Number(v) / 1024 : undefined;
  };
  return { pss: kb(/TOTAL PSS:\s*(\d+)/), rss: kb(/TOTAL RSS:\s*(\d+)/) };
}

/**
 * The compiler filter of a package's primary code, from `pm art dump <pkg>` (API 34+) or `dumpsys package dexopt`:
 * one `[status=…]` per APK and ABI in the package's section. One status alone reads as just that filter; otherwise
 * each is named by its file and ABI, in the dump's order, so a base and a split that swap filters differ.
 * Secondary dex files (loaded by the app at run time) are left out.
 */
export function parseDexoptStatus(out: string, pkg: string): string | undefined {
  const lines = out.split('\n');
  const from = lines.findIndex((l) => l.trim() === `[${pkg}]`);
  if (from < 0) return undefined;
  const rows: string[] = [];
  let file = '';
  for (const line of lines.slice(from + 1)) {
    // ART's dump heads the app's run-time dex files `known secondary dex files:` (DumpHelper.java).
    if (/^\s*\[[\w.]+\]\s*$/.test(line) || line.trim() === 'known secondary dex files:') break;
    const path = /^\s*path:\s*(\S+)/.exec(line)?.[1];
    if (path) file = path.split('/').at(-1) ?? path;
    const abi = /^\s*([\w-]+):\s*\[status=([\w-]+)\]/.exec(line);
    if (abi) rows.push(`${file} ${abi[1]} ${abi[2]}`);
  }
  if (rows.length === 1) return rows[0]?.split(' ').at(-1);
  return rows.length ? rows.join(', ') : undefined;
}

/**
 * Whether a host process is the emulator behind `serial`: the process listening on its console port when that is
 * known (`listener`), else a qemu started with that console port (`-port N` or `-ports N,M`). A qemu started
 * without one cannot be told from another emulator, so it counts as other load, never as this device.
 */
export function isEmulatorProcess(command: string, pid: number, serial: string, listener?: number): boolean {
  const port = /^emulator-(\d+)$/.exec(serial)?.[1];
  if (!port) return false;
  if (listener !== undefined) return pid === listener;
  return /qemu-system/.test(command) && /(?:^|\s)-ports?\s+(\d+)/.exec(command)?.[1] === port;
}

/** The host process listening on an emulator's console port (its qemu), from `lsof`, when there is one. */
async function consoleListener(serial: string): Promise<number | undefined> {
  const port = /^emulator-(\d+)$/.exec(serial)?.[1];
  if (!port) return undefined;
  const out = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { check: false }).catch(
    () => undefined,
  );
  const pids = new Set(
    out?.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^\d+$/.test(l)),
  );
  return pids.size === 1 ? Number([...pids][0]) : undefined;
}

/**
 * A process's start in clock ticks after boot, from `/proc/<pid>/stat` (field 22, counted after the name's last
 * `)`); undefined when the line is not that process's.
 */
export function startTicks(stat: string, pid: number): number | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0 || Number(stat.slice(0, stat.indexOf(' '))) !== pid) return undefined;
  const ticks = Number(stat.slice(close + 2).split(' ')[19]);
  return Number.isInteger(ticks) ? ticks : undefined;
}

/** An app uid from Activity Manager's user and app ids: `u0a214` is 10214. */
const appUid = (user: string, app: string) => Number(user) * 100_000 + 10_000 + Number(app);

/**
 * The process holding `component`'s activity, from `dumpsys activity activities` (its `Hist #n: ActivityRecord{…}`
 * line, then its `app=ProcessRecord{… pid:name/uXaY}`): undefined unless exactly one record is that activity.
 */
export function activityProcess(out: string, component: string): { pid: number; uid: number } | undefined {
  // One entry per record of the component; a record without an app= line (detached) keeps none.
  const records: ({ pid: number; uid: number } | undefined)[] = [];
  let mine = false;
  for (const line of out.split('\n')) {
    if (/Hist +#\d+:/.test(line)) {
      mine = line.includes(` ${component} `);
      if (mine) records.push(undefined);
    }
    const app = mine ? /app=ProcessRecord\{\S+ (\d+):\S+\/u(\d+)a(\d+)\}/.exec(line) : null;
    if (app) {
      records[records.length - 1] = { pid: Number(app[1]), uid: appUid(app[2] ?? '', app[3] ?? '') };
      mine = false;
    }
  }
  return records.length === 1 ? records[0] : undefined;
}

/** Every process of `uid` in `dumpsys activity processes`' `*APP* UID n ProcessRecord{… pid:name/…}` lines. */
export function uidProcesses(out: string, uid: number): { pid: number; name: string }[] {
  return out.split('\n').flatMap((line) => {
    const m = /\*APP\* UID (\d+) ProcessRecord\{\S+ (\d+):([^/\s]+)\//.exec(line);
    return m && Number(m[1]) === uid ? [{ pid: Number(m[2]), name: m[3] ?? '' }] : [];
  });
}

/**
 * The launched process's start on the boot clock (ms), only when it can be this launch's: it is the process Activity
 * Manager says holds the launched activity, the only process of the app's uid, and it started inside the launch
 * command's window (boot clock before and after `am start -W`, 10 ms ticks either side). Otherwise why not.
 */
export function verifiedStart(launch: {
  pkg: string;
  ticks: number | undefined;
  hz: number;
  window: { from: number | undefined; to: number | undefined };
  activity: { pid: number; uid: number } | undefined;
  processes: readonly { pid: number; name: string }[];
}): { bootStart: number } | { startRefusal: string } {
  const { pkg, ticks, hz, window, activity, processes } = launch;
  if (!activity) return { startRefusal: `Activity Manager has no single record of the activity ${pkg} launched` };
  if (processes.length !== 1 || processes[0]?.pid !== activity.pid)
    return {
      startRefusal: `the app's uid ran ${processes.length} processes (${processes.map((p) => p.name).join(', ')}), not just the launched activity's (pid ${activity.pid})`,
    };
  if (ticks === undefined || !hz || window.from === undefined || window.to === undefined)
    return { startRefusal: 'no process start or launch window was read' };
  const start = (ticks * 1000) / hz;
  const tick = 1000 / hz;
  if (start < window.from - tick || start > window.to + tick)
    return {
      startRefusal: `the process started ${Math.round(start - window.from)} ms from the launch command, outside its ${Math.round(window.to - window.from)} ms window (a process from before the launch)`,
    };
  return { bootStart: start };
}

const DUMP_SECONDS = 3;

/** Whether any of an element lies on the screen (a node scrolled off has empty or inverted bounds). */
export const visible = (e: Element, screen: { w: number; h: number }) =>
  e.frame.w > 0 &&
  e.frame.h > 0 &&
  e.frame.x < screen.w &&
  e.frame.y < screen.h &&
  e.frame.x + e.frame.w > 0 &&
  e.frame.y + e.frame.h > 0;

/** `v` rounded to a whole pixel of `[from, to)`. */
const inside = (v: number, from: number, to: number) => Math.min(to - 1, Math.max(from, Math.round(v)));

/** The centre of the part of an element on the screen, in whole pixels inside both. */
export function centre(e: Element, screen: { w: number; h: number }): [number, number] {
  const [x1, y1] = [Math.max(0, e.frame.x), Math.max(0, e.frame.y)];
  const [x2, y2] = [Math.min(screen.w, e.frame.x + e.frame.w), Math.min(screen.h, e.frame.y + e.frame.h)];
  return [inside((x1 + x2) / 2, x1, x2), inside((y1 + y2) / 2, y1, y2)];
}

/** The display as the dump saw it: `wm size` is the natural orientation, a quarter turn swaps its sides. */
export function oriented(xml: string, size: { w: number; h: number }): { w: number; h: number } {
  const rotation = Number(/<hierarchy[^>]*\brotation="(\d)"/.exec(xml)?.[1] ?? 0);
  return rotation % 2 ? { w: size.h, h: size.w } : size;
}

/** "0:01.23" (toybox ps TIME+) to ms. */
function timePlus(text: string): number {
  const parts = text.trim().split(':').map(Number);
  return Math.round(parts.reduce((total, part) => total * 60 + part, 0) * 1000);
}

/** Picks the device: by serial, else the only one attached. */
export async function androidDevice(want?: string): Promise<Device> {
  const all = await serials();
  const serial = want ?? (all.length === 1 ? all[0] : undefined);
  if (!serial || !all.includes(serial))
    throw new Error(
      `${want ? `no device ${want}` : `${all.length} devices attached`}: pass --device <serial> (\`adb devices\`)`,
    );
  const adb: Adb = async (...args) => (await run('adb', ['-s', serial, ...args])).stdout;
  const shell = (cmd: string) => adb('shell', cmd);
  const [model, release, sdk, qemu] = (
    await shell(
      'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.kernel.qemu',
    )
  )
    .split('\n')
    .map((s) => s.trim());
  return device(serial, adb, shell, {
    name: `${model ?? 'Android'}${qemu === '1' ? ' (emulator)' : ''}`,
    os: `${release ?? '?'} (API ${sdk ?? '?'})`,
    api: Number(sdk),
    listener: await consoleListener(serial),
  });
}

function device(
  serial: string,
  adb: Adb,
  shell: (cmd: string) => Promise<string>,
  { name, os, api, listener }: { name: string; os: string; api: number; listener: number | undefined },
): Device {
  const components = new Map<string, string>();
  let traceable: boolean | undefined;
  const component = async (pkg: string) => {
    const known = components.get(pkg);
    if (known) return known;
    const resolved =
      (await shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`))
        .trim()
        .split('\n')
        .at(-1) ?? '';
    if (!resolved.includes('/')) throw new Error(`${pkg} has no launcher activity on ${serial}`);
    components.set(pkg, resolved);
    return resolved;
  };
  const refresh = async () => refreshPeriod(await shell('dumpsys display'), api);
  // `wm size` prints the physical size, then an override when one is set: the display draws at the last.
  const screen = async () => {
    const [w, h] = ([...(await shell('wm size')).matchAll(/(\d+)x(\d+)/g)].at(-1)?.slice(1) ?? ['1080', '2400']).map(
      Number,
    );
    return { w: w ?? 1080, h: h ?? 2400 };
  };

  // Apps whose screen did not go idle for uiautomator since their last launch: their element taps go to Maestro.
  const restless = new Set<string>();
  /**
   * An element's centre in pixels, clamped into the screen, from `uiautomator dump`, waiting up to 10 s in all for
   * it to appear; `busy` when the screen never went idle for uiautomator.
   */
  const element = async (
    pkg: string,
    target: Target,
    size: { w: number; h: number },
  ): Promise<[number, number] | 'busy'> => {
    const t = typeof target === 'string' ? { label: target } : target;
    const deadline = Date.now() + 10_000;
    const file = '/data/local/tmp/doubletake-ui.xml';
    let found: Element[] = [];
    for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
      // uiautomator waits up to 10 s for an idle screen; a settled one dumps in about 2 s. Through a file:
      // `dump /dev/tty` prints nothing over a non-interactive adb shell.
      const seconds = Math.max(1, Math.min(DUMP_SECONDS, Math.floor(left / 1000)));
      const out = await shell(
        `rm -f ${file}; timeout ${seconds} uiautomator dump ${file} >/dev/null 2>&1; echo "dump-exit $?"; cat ${file} 2>/dev/null; rm -f ${file}`,
      );
      const xml = dumpXml(out);
      if (!xml) {
        // timeout's 124: still waiting for an idle screen. Anything else (a null root node mid-transition) retries.
        if (/dump-exit 124/.test(out)) {
          restless.add(pkg);
          return 'busy';
        }
        await sleep(250);
        continue;
      }
      const display = oriented(xml, size);
      found = find(parseUiDump(xml), t).filter((e) => visible(e, display));
      if (found.length > 1 && t.index === undefined)
        throw new Error(
          `${'id' in t ? `id ${t.id}` : `label ${t.label}`}: ${found.length} matches; pick one with index (0 is the first, top to bottom, then left to right)`,
        );
      const hit = found[t.index ?? 0];
      if (hit) return centre(hit, display);
      await sleep(250);
    }
    throw new Error(
      `${'id' in t ? `id ${t.id}` : `label ${t.label}`}: ${found.length} match(es)${t.index === undefined ? '' : `, no index ${t.index}`} within 10 s`,
    );
  };

  return {
    platform: 'android',
    id: serial,
    isHostProcess: (command, pid) => isEmulatorProcess(command, pid, serial, listener),
    name,
    os,
    async prepare() {
      await shell(
        'settings put global sysui_demo_allowed 1; am broadcast -a com.android.systemui.demo -e command enter; am broadcast -a com.android.systemui.demo -e command clock -e hhmm 1200; am broadcast -a com.android.systemui.demo -e command battery -e level 100 -e plugged false',
      );
    },
    async appId(apk) {
      const tool = await aapt2();
      if (!tool) throw new Error('set ANDROID_HOME so doubletake can read the package name with aapt2');
      const out = (await run(tool, ['dump', 'badging', apk])).stdout;
      const pkg = /package: name='([^']+)'/.exec(out)?.[1];
      if (!pkg) throw new Error(`aapt2 found no package name in ${apk}`);
      return pkg;
    },
    async install(apk) {
      await adb('install', '-r', '-d', apk);
    },
    async uninstall(pkg) {
      await shell(`pm uninstall ${pkg} >/dev/null 2>&1 || true`);
    },
    async isInstalled(pkg) {
      return (await shell(`pm path ${pkg} || true`)).includes('package:');
    },
    async terminate(pkg) {
      restless.delete(pkg);
      await shell(`am force-stop ${pkg}`);
    },
    async launch(pkg, origin) {
      restless.delete(pkg);
      const before = Date.now();
      // The boot clock (/proc/uptime) on both sides of the launch command: the window its process must start in.
      const out = await shell(`cat /proc/uptime; am start -W -n ${await component(pkg)}; cat /proc/uptime`);
      const { totalTime, activity } = parseAmStart(out);
      // A filmed launch takes its process from Activity Manager's one record of the launched activity (system_server's
      // state, no call into the app); the others, and a filmed one without that record, from the package's process.
      const records = origin ? await shell('dumpsys activity activities') : '';
      const holder = activity === undefined ? undefined : activityProcess(records, activity);
      const pid = holder?.pid ?? Number((await shell(`pidof ${pkg} || true`)).trim().split(/\s+/)[0]);
      // A filmed launch without one record of its activity and no default process has nothing to time from: the case,
      // not the experiment, is refused.
      if (!pid && origin)
        throw new Refusal(
          'NoLaunchOrigin',
          `Activity Manager has no single record of the activity ${pkg} launched (${activity ?? 'none reported'}), and ${pkg} runs no default process`,
        );
      if (!pid) throw new Error(`${pkg} is not running after am start: ${out.trim()}`);
      // TotalTime counts from the intent; the process starts a few ms later. Marks are timed from the intent
      // (ActivityTaskManager's START line), as Android's own TTID is.
      const startLine = (
        await shell(`logcat -d -v epoch -s ActivityTaskManager:I | grep 'START u0' | grep '${pkg}' | tail -1`)
      ).trim();
      const t = Number(/^\s*(\d+\.\d+)/.exec(startLine)?.[1]);
      const offset = await clockOffset(shell);
      const launched = {
        t0: Number.isFinite(t) && t * 1000 >= before + offset - 5000 ? t * 1000 - offset : before,
        pid,
        ttid: totalTime,
      };
      if (!origin) return launched;
      // Every process of the activity's uid (Activity Manager's records again), and the start of its process.
      // dumpsys on its own, so its failure stops the launch instead of reading as no processes.
      const processes = await shell('dumpsys activity processes');
      const [hz = '', stat = ''] = (
        await shell(`getconf CLK_TCK; echo @@; cat /proc/${pid}/stat 2>/dev/null || true`)
      ).split('@@\n');
      const uptimes = [...out.matchAll(/^\s*(\d+\.\d+)\s+\d+\.\d+\s*$/gm)].map((m) => Number(m[1]) * 1000);
      return {
        ...launched,
        ...verifiedStart({
          pkg,
          ticks: holder ? startTicks(stat.trim(), holder.pid) : undefined,
          hz: Number(hz.trim()),
          window: { from: uptimes[0], to: uptimes.at(-1) },
          activity: holder,
          processes: holder ? uidProcesses(processes, holder.uid) : [],
        }),
      };
    },
    async compile(pkg, mode) {
      for (const cmd of mode === 'none' ? [] : [`--reset ${pkg}`, `-f -m ${mode} ${pkg}`]) {
        const out = await shell(`cmd package compile ${cmd} 2>&1 || true`);
        if (out.includes('Success')) continue;
        throw new Error(
          `cmd package compile ${cmd}: ${out.trim()}${cmd.startsWith('--reset') ? ' (before Android 14 it can need root: use a rooted emulator image, or --compile none)' : ''}`,
        );
      }
      const dump = await shell(`pm art dump ${pkg} 2>/dev/null || dumpsys package dexopt`);
      const status = parseDexoptStatus(dump, pkg);
      if (!status) throw new Error(`no ART status for ${pkg} in pm art dump or dumpsys package dexopt`);
      return status;
    },
    async cpuMs(pid) {
      const time = (await shell(`ps -o TIME+= -p ${pid}`)).trim().split('\n').at(-1) ?? '';
      if (!/^[\d:.]+$/.test(time)) throw new Error(`the app (pid ${pid}) is gone: it crashed or was terminated`);
      return timePlus(time);
    },
    async threads(pid) {
      // A worker that exits between the glob and cat makes cat fail; the other threads' rows still count.
      const out = await shell(`getconf CLK_TCK; cat /proc/${pid}/task/*/stat 2>/dev/null || true`);
      const [hz = '', ...stats] = out.split('\n');
      const threads = parseTaskStats(stats.join('\n'), pid, Number(hz));
      if (!Number(hz) || !threads.length) throw new Error(`the app (pid ${pid}) is gone: it crashed or was terminated`);
      return threads;
    },
    async memory(pid) {
      const meminfo = parseMeminfo(await shell(`dumpsys meminfo ${pid}`));
      const hwm = /VmHWM:\s*(\d+)/.exec(await shell(`cat /proc/${pid}/status 2>/dev/null || true`))?.[1];
      return { endMiB: meminfo.pss, peakMiB: hwm ? Number(hwm) / 1024 : undefined };
    },
    logs: (pkg) =>
      logTap('adb', ['-s', serial, 'logcat', '-v', 'epoch', '-T', '1'], (line) => {
        // SDK lines and app marks carry the app's own clock; the platform's lines are timed by logcat.
        const event = parseSdkLine(line);
        if (!event) return androidMark(line, pkg);
        const pid = logcatLine(line)?.pid;
        return pid === undefined ? event : { ...event, pid };
      }),
    clockOffset: () => clockOffset(shell),
    async record(path): Promise<Recording> {
      const remote = `/data/local/tmp/doubletake-${Date.now()}.mp4`;
      // The shell prints screenrecord's pid, then waits for it: the adb child exits once the MP4 is written.
      const first = Promise.withResolvers<string>();
      const child = stream(
        'adb',
        ['-s', serial, 'shell', `screenrecord --bit-rate 8000000 ${remote} & echo $!; wait`],
        (line) => first.resolve(line.trim()),
      );
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const timer = setTimeout(() => first.resolve(''), 2000);
      const pid = await first.promise;
      clearTimeout(timer);
      if (!/^\d+$/.test(pid)) throw new Error('screenrecord did not start');
      await sleep(500);
      const clock: { startedAt?: number; bootToHost?: number; deviceStartedAt?: number } = {};
      return {
        get startedAt() {
          return clock.startedAt;
        },
        get bootToHost() {
          return clock.bootToHost;
        },
        get deviceStartedAt() {
          return clock.deviceStartedAt;
        },
        async stop() {
          await shell(`kill -INT ${pid} 2>/dev/null || true`);
          const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
          if (!done) {
            await stop(child, 'SIGKILL');
            throw new Error('screenrecord did not finish its file within 15 s');
          }
          await adb('pull', remote, path);
          await shell(`rm -f ${remote}`);
          const sample = frameClock(await readFile(path));
          if (sample) {
            const offset = await clockOffset(shell);
            clock.deviceStartedAt = sample.first - sample.realMinusBoot;
            clock.startedAt = sample.first - offset;
            clock.bootToHost = sample.realMinusBoot - offset;
          }
          return path;
        },
      };
    },
    async openUrl(url) {
      await shell(`am start -W -a android.intent.action.VIEW -d '${url.replaceAll("'", '')}'`);
    },
    frames: {
      reset: async (pkg) => void (await shell(`dumpsys gfxinfo ${pkg} reset`)),
      read: async (pkg) => parseGfxinfo(await shell(`dumpsys gfxinfo ${pkg}`)),
    },
    async look(png) {
      const remote = `/data/local/tmp/doubletake-look-${Date.now()}`;
      try {
        await shell(`screencap -p ${remote}.png && uiautomator dump ${remote}.xml >/dev/null`);
        await adb('pull', `${remote}.png`, png);
        return { elements: parseUiDump(await shell(`cat ${remote}.xml`)) };
      } finally {
        await shell(`rm -f ${remote}.png ${remote}.xml`);
      }
    },
    async traceInput(pid, taps) {
      // FrameTimeline came in API 31, but the perfetto CLI's --background-wait (a trace verified running before the
      // window) only in API 33.
      if (api < 33)
        throw new Refusal(
          'NotOnThisPlatform',
          `frame presents need Perfetto's FrameTimeline and \`perfetto --background-wait\` (API 33+), not on ${os}`,
        );
      // API 34 can register the input data source without the config this trace sends (android_input_event_config
      // came later), and not every newer build registers it (some only on userdebug): need 35+ and ask perfetto.
      if (taps)
        traceable ??=
          api >= MIN_INPUT_TRACE_API &&
          (await shell('perfetto --query 2>/dev/null | grep -c android.input.inputevent || true')).trim() !== '0';
      if (taps && !traceable)
        throw new Refusal(
          'NotOnThisPlatform',
          `tap latency on Android needs Perfetto's input trace (android.input.inputevent), which ${os} does not offer`,
        );
      const remote = `/data/misc/perfetto-traces/doubletake-${Date.now()}.pftrace`;
      const config = Buffer.from(traceConfig(taps)).toString('base64');
      // Lateness counts in the display's refresh period: only one that cannot change during the run.
      const period = await refresh();
      // --background-wait returns once every data source has started, printing the tracing process's pid.
      const out = await shell(`echo ${config} | base64 -d | perfetto --background-wait --txt -c - -o ${remote}`);
      const tracer = /^\s*(\d+)\s*$/m.exec(out)?.[1];
      if (!tracer) throw new Error(`perfetto did not start: ${out.trim()}`);
      return {
        async stop(keep) {
          // FrameTimeline writes a frame once a later composition retires its present fence: redraw the status bar's
          // demo clock (prepare's 12:00) so the last tap's frames reach the trace. SIGTERM then makes perfetto write
          // the trace; wait for it to exit, at most 10 s.
          const left = await shell(
            `${demoClock('1201')}; sleep 0.3; ${demoClock('1200')}; sleep 0.3; kill -TERM ${tracer}; for i in $(seq 100); do kill -0 ${tracer} 2>/dev/null || exit 0; sleep 0.1; done; echo running`,
          );
          if (left.includes('running')) throw new Error('perfetto did not finish its trace within 10 s');
          const dir = await mkdtemp(join(tmpdir(), 'doubletake-'));
          try {
            const local = keep ?? join(dir, 'input.pftrace');
            await adb('pull', remote, local);
            const vsync = typeof period === 'number' ? period : undefined;
            const parsed = parseInputTrace(await readFile(local), pid, vsync);
            return typeof period === 'string' ? { ...parsed, noRefresh: period } : parsed;
          } finally {
            await shell(`rm -f ${remote}`);
            await rm(dir, { recursive: true, force: true });
          }
        },
      };
    },
    async input(pkg, actions, _alerts, sent, timed) {
      const { w, h } = await screen();
      const dp = Number(/(\d+)\s*$/.exec((await shell('wm density')).trim())?.[1] ?? 160) / 160;
      const px = (at: Point): [number, number] =>
        Array.isArray(at) ? [at[0] * w, at[1] * h] : [at.points[0] * dp, at.points[1] * dp];
      const xy = (at: Point) => px(at).map(Math.round).join(' ');
      for (const a of actions) {
        let start = Date.now();
        if ('swipe' in a) await shell(`input swipe ${xy(a.swipe.from)} ${xy(a.swipe.to)} ${a.swipe.duration}`);
        else if (isPoint(a.tap)) await shell(`input tap ${xy(a.tap)}`);
        else {
          // A timed window taps through adb only, the same way every run: Maestro's start-up would be timed.
          const at = !timed && restless.has(pkg) ? 'busy' : await element(pkg, a.tap, { w, h });
          if (at === 'busy') {
            if (timed)
              throw new Refusal(
                'NoIdleScreen',
                'a timed element tap needs a screen uiautomator can read, and this one never went idle: tap a point, or keep the element tap in setup',
              );
            // Maestro picks among several matches by its own rule: an indexed target would mean another element.
            if (typeof a.tap !== 'string' && a.tap.index !== undefined)
              throw new Error(
                'an element tap with index cannot fall back to Maestro (the screen never went idle for uiautomator): tap a point, or an unambiguous label or id',
              );
            await maestroInline(serial, pkg, maestroCommands([a], px));
            continue;
          }
          start = Date.now();
          await shell(`input tap ${at.join(' ')}`);
        }
        sent?.(start, Date.now());
      }
    },
  };
}

/** The first API level whose input trace takes `android_input_event_config`. */
const MIN_INPUT_TRACE_API = 35;

const demoClock = (hhmm: string) =>
  `am broadcast -a com.android.systemui.demo -e command clock -e hhmm ${hhmm} >/dev/null`;

/** Device clock minus host clock, from the midpoint of one `date` round trip (a few ms on a local emulator). */
async function clockOffset(shell: (cmd: string) => Promise<string>): Promise<number> {
  const before = Date.now();
  const now = Number((await shell('date +%s%3N')).trim());
  const after = Date.now();
  return Number.isFinite(now) ? now - (before + after) / 2 : 0;
}
