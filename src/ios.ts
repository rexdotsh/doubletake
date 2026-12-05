import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { axe as axeInput } from './axe.ts';
import { type Device, type Recording, Refusal, logTap } from './device.ts';
import { parseSdkLine } from './events.ts';
import { psTime } from './host.ts';
import { run, stop, stream, which } from './sh.ts';
import { parseThreadList } from './threads.ts';
import { iosMark, osLogTime } from './timeline.ts';
import { dig, isRecord } from './util.ts';

type SimDevice = { udid: string; name: string; state: string; runtime: string };

async function simctl(...args: string[]) {
  return (await run('xcrun', ['simctl', ...args])).stdout;
}

function runtimeName(id: string): string {
  return id
    .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '')
    .replace(/-/g, ' ')
    .replace(/ (\d+) (\d+)$/, ' $1.$2');
}

export async function listSimulators(): Promise<SimDevice[]> {
  const parsed: unknown = JSON.parse(await simctl('list', 'devices', '-j'));
  const devices = dig(parsed, 'devices');
  if (!isRecord(devices)) throw new Error('simctl list devices -j: no devices');
  return Object.entries(devices).flatMap(([runtime, list]) =>
    (Array.isArray(list) ? list : []).flatMap((d: unknown): SimDevice[] => {
      const [udid, name, state] = [dig(d, 'udid'), dig(d, 'name'), dig(d, 'state')];
      if (
        typeof udid !== 'string' ||
        typeof name !== 'string' ||
        typeof state !== 'string' ||
        dig(d, 'isAvailable') === false
      )
        return [];
      return [{ udid, name, state, runtime: runtimeName(runtime) }];
    }),
  );
}

async function plist(app: string, key: string): Promise<string> {
  return (await run('plutil', ['-extract', key, 'raw', '-o', '-', join(app, 'Info.plist')])).stdout.trim();
}

// A simulator app is a host process, so its exec time is in the host's process table, to the microsecond.
// simctl launch itself takes 0.2 to 0.6 s, too noisy to time from. Node cannot call proc_pidinfo; python3 ships with Xcode.
const PROC_START = `
import ctypes, struct, sys
buf = ctypes.create_string_buffer(136)
if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo(int(sys.argv[1]), 3, ctypes.c_uint64(0), buf, 136) != 136: sys.exit(1)
sec, usec = struct.unpack_from('<QQ', buf, 120)
print(sec * 1000 + usec / 1000)
`;

// UIKit's debug log line for each touch it sends to the app's windows (down, each move, up), in the app's process.
const TOUCH_LINE = 'Sending UIEvent type: 0; subtype: 0; to windows:';

type Display = { id: string; name: string; w: number; h: number };

/**
 * The displays simctl lists when it "cannot choose between <n> displays" (`--display=<id>  <name> <w>x<h>`), or
 * undefined when it did not have to choose. `complete`: every one of the n parsed, with distinct ids.
 */
export function parseDisplays(stderr: string): { count: number; displays: Display[]; complete: boolean } | undefined {
  const count = /cannot choose between (\d+) displays/i.exec(stderr)?.[1];
  if (!count) return undefined;
  const displays = [...stderr.matchAll(/--display=(\S+)\s+(.*?)\s+(\d+)x(\d+)\s*$/gm)].map((m) => ({
    id: m[1] ?? '',
    name: m[2] ?? '',
    w: Number(m[3]),
    h: Number(m[4]),
  }));
  const complete = displays.length === Number(count) && new Set(displays.map((d) => d.id)).size === displays.length;
  return { count: Number(count), displays, complete };
}

const ratio = (w: number, h: number) => Math.min(w, h) / Math.max(w, h);

/** The one display whose aspect ratio is the screen's (in points, either orientation) within 1%, if only one is. */
export function pickDisplay(displays: readonly Display[], screen: { w: number; h: number }): Display | undefined {
  const want = ratio(screen.w, screen.h);
  const fits = displays.filter((d) => Math.abs(ratio(d.w, d.h) - want) / want < 0.01);
  return fits.length === 1 ? fits[0] : undefined;
}

async function processStart(pid: number): Promise<number> {
  return Number((await run('/usr/bin/python3', ['-c', PROC_START, String(pid)])).stdout.trim());
}

// Per thread: PROC_PIDLISTTHREADIDS (28), then PROC_PIDTHREADID64INFO (15), whose times are in ns.
const THREADS = `
import ctypes, struct, sys
lib = ctypes.CDLL('/usr/lib/libproc.dylib')
pid = int(sys.argv[1])
ids = (ctypes.c_uint64 * 4096)()
n = lib.proc_pidinfo(pid, 28, ctypes.c_uint64(0), ids, ctypes.sizeof(ids))
if n <= 0: sys.exit(1)
buf = ctypes.create_string_buffer(112)
for tid in ids[: n // 8]:
    if lib.proc_pidinfo(pid, 15, ctypes.c_uint64(tid), buf, 112) != 112:
        print('%d\t\t' % tid)
        continue
    user, system = struct.unpack_from('<QQ', buf, 0)
    name = buf.raw[48:112].split(b'\\0', 1)[0].decode('utf-8', 'replace').replace('\\t', ' ').replace('\\n', ' ')
    print('%d\\t%.3f\\t%s' % (tid, (user + system) / 1e6, name))
`;

async function threads(pid: number) {
  const out = await run('/usr/bin/python3', ['-c', THREADS, String(pid)], { check: false });
  if (out.code !== 0)
    throw new Error(`the app (pid ${pid}) is gone: it crashed or was terminated, or the simulator shut down`);
  return parseThreadList(out.stdout);
}

/** Picks the simulator: by udid or name, else the only booted one. Boots it when asked by name or udid. */
export async function iosDevice(want?: string): Promise<Device> {
  const all = await listSimulators();
  const booted = all.filter((d) => d.state === 'Booted');
  const sim = want ? all.find((d) => d.udid === want || d.name === want) : booted.length === 1 ? booted[0] : undefined;
  if (!sim) {
    const why = want ? `no simulator named or with udid ${want}` : `${booted.length} simulators are booted`;
    throw new Error(`${why}: pass --device <udid|name> (\`xcrun simctl list devices\`)`);
  }
  if (sim.state !== 'Booted') await simctl('boot', sim.udid);
  await simctl('bootstatus', sim.udid, '-b');
  return simulator(sim.udid, sim.name, sim.runtime, (await which('axe')) ?? undefined);
}

function simulator(udid: string, name: string, os: string, axe: string | undefined): Device {
  let screen: { w: number; h: number } | undefined;
  const input = axe ? axeInput(axe, udid) : undefined;
  const executables = new Map<string, string>();
  /**
   * `--display` for simctl's screenshots and recordings, read before each capture: on a device with more than one
   * (a foldable), the display whose shape is the screen AXe reads now (the app's, folded or not), else a refusal
   * naming them. One display: no flag. A single simctl probe tells which kind of device it is.
   */
  let single: boolean | undefined;
  const display = async (): Promise<string[]> => {
    if (single) return [];
    const probe = await run('xcrun', ['simctl', 'io', udid, 'screenshot', '/dev/null'], { check: false });
    const listed = parseDisplays(probe.stderr);
    single = listed === undefined;
    if (!listed) return [];
    const now = input ? await input.screen() : undefined;
    const picked = listed.complete && now ? pickDisplay(listed.displays, now) : undefined;
    if (!picked)
      throw new Refusal(
        'MultipleDisplays',
        `the simulator has ${listed.count} displays (${listed.displays.map((d) => `${d.name} ${d.w}x${d.h}`).join(', ') || 'unreadable'}) and ${!listed.complete ? 'doubletake could not read them all' : now ? `none alone has the shape of the screen the app is on (${now.w}x${now.h} points)` : 'without AXe doubletake cannot tell which one the app is on'}`,
      );
    return [`--display=${picked.id}`];
  };
  return {
    platform: 'ios',
    id: udid,
    // The simulator's launchd_sim, whose argument is a file under its own device folder; apps run below it.
    isHostProcess: (command) => command.startsWith('launchd_sim ') && command.includes(`/Devices/${udid}/`),
    name,
    os,
    async prepare() {
      await simctl(
        'status_bar',
        udid,
        'override',
        '--time',
        '9:41',
        '--dataNetwork',
        'wifi',
        '--wifiBars',
        '3',
        '--batteryState',
        'charged',
        '--batteryLevel',
        '100',
      );
    },
    appId: (app) => plist(app, 'CFBundleIdentifier'),
    async clone(app, appId, dir) {
      const extensions = await Promise.all(
        ['PlugIns', 'Extensions'].map((d) => readdir(join(app, d)).catch((): string[] => [])),
      );
      if (extensions.flat().length)
        throw new Error(
          `${basename(app)} embeds app extensions, whose ids must share the app's prefix: --side-by-side cannot clone it`,
        );
      const copy = join(dir, basename(app));
      await rm(copy, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      await run('ditto', [app, copy]);
      await run('plutil', ['-replace', 'CFBundleIdentifier', '-string', appId, join(copy, 'Info.plist')]);
      // Ad-hoc and without entitlements: the simulator refuses an ad-hoc app that claims store entitlements.
      await run('codesign', ['--force', '--sign', '-', '--timestamp=none', copy]);
      return copy;
    },
    async install(app) {
      await simctl('install', udid, app);
      executables.set(await plist(app, 'CFBundleIdentifier'), await plist(app, 'CFBundleExecutable'));
    },
    async uninstall(appId) {
      await run('xcrun', ['simctl', 'uninstall', udid, appId], { check: false });
    },
    async isInstalled(appId) {
      return (await run('xcrun', ['simctl', 'get_app_container', udid, appId], { check: false })).code === 0;
    },
    async terminate(appId) {
      await run('xcrun', ['simctl', 'terminate', udid, appId], { check: false });
    },
    async launch(appId) {
      const out = await simctl('launch', udid, appId);
      const pid = Number(/:\s*(\d+)/.exec(out)?.[1]);
      if (!pid) throw new Error(`simctl launch printed no pid: ${out}`);
      const t0 = await processStart(pid);
      return { t0, pid, origin: t0 };
    },
    cpuMs: async (pid) =>
      psTime(
        (
          await run('ps', ['-o', 'time=', '-p', String(pid)]).catch(() => {
            throw new Error(`the app (pid ${pid}) is gone: it crashed or was terminated, or the simulator shut down`);
          })
        ).stdout,
      ),
    threads,
    async memory(pid) {
      const dir = await mkdtemp(join(tmpdir(), 'doubletake-'));
      try {
        const file = join(dir, 'footprint.json');
        await run('footprint', ['-p', String(pid), '--noCategories', '-f', 'bytes', '-j', file]);
        const json: unknown = JSON.parse(await readFile(file, 'utf8'));
        const mib = (key: string) => {
          const bytes = dig(json, 'processes', 0, 'auxiliary', key);
          return typeof bytes === 'number' ? bytes / 2 ** 20 : undefined;
        };
        return { endMiB: mib('phys_footprint'), peakMiB: mib('phys_footprint_peak') };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async logs(appId) {
      const executable = executables.get(appId);
      const lines = ['[doubletake]', '[perf-mark]', 'Running \\"', TOUCH_LINE]
        .map((text) => `eventMessage CONTAINS "${text}"`)
        .join(' OR ');
      const predicate = executable ? `process == "${executable}" AND (${lines})` : lines;
      return logTap(
        'xcrun',
        ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'ndjson', '--level', 'debug', '--predicate', predicate],
        (line) => {
          if (!line.startsWith('{')) return null;
          const json: unknown = JSON.parse(line);
          const message = dig(json, 'eventMessage');
          const writer = dig(json, 'processID');
          const time = dig(json, 'timestamp');
          if (typeof message !== 'string') return null;
          const pid = typeof writer === 'number' ? writer : undefined;
          const event = parseSdkLine(message);
          if (event) return pid === undefined ? event : { ...event, pid };
          if (typeof time !== 'string') return null;
          if (message.startsWith(TOUCH_LINE)) return { kind: 'touch', t: osLogTime(time), pid };
          return iosMark(message, osLogTime(time), pid);
        },
      );
    },
    clockOffset: () => Promise.resolve(0),
    async record(path): Promise<Recording> {
      const shows = await display();
      const child = stream(
        'xcrun',
        ['simctl', 'io', udid, 'recordVideo', ...shows, '--codec=h264', '--force', path],
        () => {},
      );
      const startedAt = await new Promise<number | undefined>((resolve) => {
        child.stderr?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('Recording started')) resolve(Date.now());
        });
        setTimeout(() => resolve(undefined), 5000);
      });
      if (startedAt === undefined) throw new Error('simctl recordVideo did not start within 5 s');
      return {
        startedAt,
        async moved() {
          if (!shows.length) return undefined;
          const now = await display().catch((error: unknown) => [
            String(error instanceof Error ? error.message : error),
          ]);
          return now.join() === shows.join()
            ? undefined
            : `the app moved off the recorded display (${shows.join()}) during the run (now: ${now.join()})`;
        },
        async stop() {
          await stop(child);
          return path;
        },
      };
    },
    async openUrl(url) {
      await simctl('openurl', udid, url);
      // iOS asks "Open in …?" for every URL opened from outside; without AXe the prompt stays up.
      await input?.acceptOpen();
    },
    async look(png) {
      await simctl('io', udid, 'screenshot', ...(await display()), png);
      if (!input)
        throw new Error('the accessibility tree on the iOS Simulator needs AXe: brew install cameroncooke/axe/axe');
      return input.tree();
    },
    async prepareInput() {
      // After setup and before the window: the app on screen sets the orientation AXe's points follow.
      if (input) screen = await input.screen();
    },
    async input(_appId, actions, alerts, sent) {
      if (!input) throw new Error('taps and swipes on the iOS Simulator need AXe: brew install cameroncooke/axe/axe');
      screen ??= await input.screen();
      await input.input(screen, actions, alerts, sent);
    },
  };
}
