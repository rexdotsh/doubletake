import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { allSteps, loadBench, ms, selectCases } from './bench.ts';
import type { Device } from './device.ts';
import { COMPILE_MODES, type CompileMode, Refusal, checkAppId } from './device.ts';
import { androidDevice } from './android.ts';
import { appRoot, bundleReport, groupAppCode, readBundle } from './bundle.ts';
import { readSeriesStates, runBench, runCheck } from './experiment.ts';
import { symbolFiles } from './profile/session.ts';
import { serve } from './mcp.ts';
import { iosDevice, listSimulators } from './ios.ts';
import type { Platform } from './metrics.ts';
import { type Host, OWNER_ENV, OWNER_FILE, runRemote, sendArtifact } from './remote.ts';
import { card, summary } from './report.ts';
import { run, which } from './sh.ts';
import {
  type Experiment,
  type Variant,
  claimExperiment,
  resumeDir,
  home,
  loadExperiment,
  newId,
  saveExperiment,
} from './store.ts';
import { ffmpegPath, ffprobePath } from './visual.ts';
import { CLAIM_ENV, detach, jobId, progress } from './jobs.ts';
import { openExperiment } from './open.ts';
import { query } from './query.ts';
import { readLaunches, timelineSvg, timelineText, timelines } from './timeline-report.ts';
import { isBlockLoad, whyOf, whyText } from './why.ts';

const USAGE = `doubletake ${pkg.version}: A/B performance for React Native apps on simulators and emulators

  doubletake bench <file> --base <app> --head <app>   paired runs of two builds, a verdict per case
  doubletake check <file> --head <app>                each case once: does it work, what does it read?
  doubletake report [exp|latest] [--format text|md|json] [--comment <pr> [--repo owner/name]]
  doubletake look [--platform ios|android] [--device id] [--out file.png]
                                                      what is on screen: a screenshot and the accessibility tree
  doubletake query [exp|latest] [--case name] [--metric name]
                                                      every run's values and refusals, as JSON
  doubletake progress <exp>                           a --detach job: running, done or failed, its log, its result
  doubletake open [exp|latest] [--out file]           one Perfetto trace of the experiment (ui.perfetto.dev)
  doubletake timeline [exp|latest] [--case name] [--format text|json] [--out dir]
                                                      launch timelines: marks per launch, median waterfalls, SVGs
  doubletake why [exp|latest] [--case name] [--format text|json]
                                                      what moved with each primary, ranked, and what to run next
  doubletake bundle <js> <map> [<base js> <base map>] what a Metro bundle ships, by package; with a base, the change
  doubletake status                                   what this machine can measure
  doubletake mcp                                      an MCP server (stdio) with the same commands as tools

  <app>     a .app (iOS Simulator) or .apk (Android) build, installed:<bundle id>, or with --host,
            host:<path> for a build already on that machine
  --case <name>           only this case (repeatable)
  --quick                 only the bench file's first case (unless --case): a first signal in minutes, then the full run
  --pairs auto|<n>        auto: planned looks at 8, 12, 18, 26, 40 pairs (default); n: one look at n
  --runs <n>              measured runs per block (default: the bench file's, else 3)
  --warmup <n>            discarded runs at the start of each block (default 1)
  --labels <base>,<head>  what reports call the sides (default: the build file names)
  --platform ios|android  when the builds do not say
  --device <id|name>      simulator udid or name, or adb serial
  --host "<ssh command>"  run on that machine (e.g. "ssh mac"): builds and bench file go over, results come back
  --host-init "<shell>"   run first on the host (e.g. ". ~/env.sh")
  --video [case]          after the pairs, film one more run per side and put them side by side
  --profile               after each case's pairs, profiled pairs (never timed): native (simpleperf on Android,
                          sample on iOS) and JS (Hermes, with --metro or the bench's profile hook); a check
                          profiles head once; with --pairs 0, profiles only
  --profile-pairs <n>     profiled pairs per case (default 6)
  --why auto|off          auto (default): a case whose primary decided a direction gets profiled pairs after its
                          pairs, as --profile gives every case; off: none unless --profile
  --metro <url>           Metro for JS profiles of a dev build (e.g. http://localhost:8081)
  --base-map, --head-map <file>          the JS source map (default: <build>.map beside the build)
  --base-mapping, --head-mapping <file>  the R8 mapping (default: <build>.mapping.txt beside the build)
  --side-by-side          iOS: install both builds as copies under <bundle id>.doubletake{base,head}, so both stay
                          installed (no reinstall per block); copies have no entitlements and fresh containers
  --compile <mode>        Android: the ART state each block starts in, after clearing earlier blocks' JIT
                          profiles: speed-profile (default: the profiles ART has at compile time, such as an installed baseline profile),
                          verify (no AOT code), speed (all AOT), or none (left as installed)
  --queue <duration>      how long the whole bench may wait for a quiet host (default 30m), then exit 4
  --resume                bench: go on with experiment --id after exit 7 (same builds and device): finished
                          cases stay, cut series continue from their pairs after fresh warm-up blocks
  --deadline <duration>   bench: finish within this from the start: no pair, case, profile or film starts that
                          would end past it, and the verdict comes from the pairs done (e.g. 25m under a 30-min lock)
  --fail-on-regression    exit 6 when a primary is worse (CI)
  --json                  print the experiment record (look, query, progress: JSON too)
  --detach                bench and check: start in the background, print the experiment id (see progress)

  environment (on the host): DOUBLETAKE_BUSY_LIMIT, DOUBLETAKE_IGNORE_BACKGROUND, DOUBLETAKE_BETWEEN_PAIRS (README)

  exit codes: 0 done · 1 error · 4 a primary or a case was refused · 5 not every primary decided · 6 regression
              · 7 the host's lock queue stopped it between pairs: --resume --id <id> goes on from its pairs
`;

type Flags = {
  base?: string;
  head?: string;
  case?: string[];
  pairs?: string;
  runs?: string;
  warmup?: string;
  labels?: string;
  platform?: string;
  device?: string;
  host?: string;
  'host-init'?: string;
  id?: string;
  video?: string;
  queue?: string;
  deadline?: string;
  compile?: string;
  'side-by-side'?: boolean;
  quick?: boolean;
  resume?: boolean;
  'fail-on-regression'?: boolean;
  profile?: boolean;
  'profile-pairs'?: string;
  why?: string;
  metro?: string;
  'base-map'?: string;
  'head-map'?: string;
  'base-mapping'?: string;
  'head-mapping'?: string;
  json?: boolean;
  detach?: boolean;
  metric?: string;
  format?: string;
  comment?: string;
  repo?: string;
  out?: string;
  help?: boolean;
  version?: boolean;
};

const OPTIONS = {
  base: { type: 'string' },
  head: { type: 'string' },
  case: { type: 'string', multiple: true },
  pairs: { type: 'string' },
  runs: { type: 'string' },
  warmup: { type: 'string' },
  labels: { type: 'string' },
  platform: { type: 'string' },
  device: { type: 'string' },
  host: { type: 'string' },
  'host-init': { type: 'string' },
  id: { type: 'string' },
  video: { type: 'string' },
  queue: { type: 'string' },
  deadline: { type: 'string' },
  compile: { type: 'string' },
  'side-by-side': { type: 'boolean' },
  quick: { type: 'boolean' },
  resume: { type: 'boolean' },
  'fail-on-regression': { type: 'boolean' },
  profile: { type: 'boolean' },
  'profile-pairs': { type: 'string' },
  why: { type: 'string' },
  metro: { type: 'string' },
  'base-map': { type: 'string' },
  'head-map': { type: 'string' },
  'base-mapping': { type: 'string' },
  'head-mapping': { type: 'string' },
  json: { type: 'boolean' },
  detach: { type: 'boolean' },
  metric: { type: 'string' },
  format: { type: 'string' },
  comment: { type: 'string' },
  repo: { type: 'string' },
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

const out = (s: string): void => void process.stdout.write(`${s}\n`);
const log = (s: string): void => void process.stderr.write(`${s}\n`);

function compileMode(flag: string | undefined): CompileMode {
  const mode = COMPILE_MODES.find((m) => m === (flag ?? 'speed-profile'));
  if (!mode) throw new Error(`--compile is ${COMPILE_MODES.join(', ')}, not ${flag}`);
  return mode;
}

function platformOf(flags: Flags, specs: (string | undefined)[]): Platform {
  if (flags.platform === 'ios' || flags.platform === 'android') return flags.platform;
  if (flags.platform) throw new Error(`--platform is ios or android, not ${flags.platform}`);
  const kinds = new Set<Platform>();
  for (const spec of specs) {
    if (spec?.replace(/\/$/, '').endsWith('.app')) kinds.add('ios');
    if (spec?.endsWith('.apk')) kinds.add('android');
  }
  const [only] = kinds;
  if (only && kinds.size === 1) return only;
  throw new Error('say which platform: --platform ios|android');
}

async function openDevice(platform: Platform, want?: string): Promise<Device> {
  return platform === 'ios' ? iosDevice(want) : androidDevice(want);
}

async function hostLine(): Promise<string> {
  const cpu = cpus()[0]?.model.trim() ?? 'unknown CPU';
  const gb = Math.round(totalmem() / 2 ** 30);
  const os =
    process.platform === 'darwin'
      ? `macOS ${(await run('sw_vers', ['-productVersion'], { check: false })).stdout.trim()}`
      : process.platform;
  return `${cpu}, ${gb} GB, ${os}`;
}

async function variant(
  device: Device,
  role: 'base' | 'head',
  spec: string,
  label: string | undefined,
): Promise<Variant> {
  if (spec.startsWith('installed:'))
    return {
      role,
      spec,
      appId: checkAppId(spec.slice('installed:'.length)),
      label: label ?? spec.slice('installed:'.length),
    };
  const artifact = resolve(spec);
  return {
    role,
    spec,
    artifact,
    appId: checkAppId(await device.appId(artifact)),
    label: label ?? basename(artifact).replace(/\.(app|apk)\/?$/, ''),
  };
}

function int(text: string | undefined, name: string): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} takes a whole number`);
  return n;
}

async function remote(command: 'bench' | 'check', file: string, ssh: string, flags: Flags): Promise<void> {
  const host: Host = { ssh, init: flags['host-init'] };
  const id = flags.id ?? newId('exp');
  const sides: [string, string | undefined][] = [
    ['--base', flags.base],
    ['--head', flags.head],
  ];
  const sent: string[] = [];
  for (const [flag, spec] of sides) {
    if (!spec) continue;
    if (spec.startsWith('installed:')) sent.push(flag, spec);
    else if (spec.startsWith('host:')) sent.push(flag, spec.slice('host:'.length));
    else sent.push(flag, await sendArtifact(host, resolve(spec)));
  }
  const labels =
    flags.labels ??
    [flags.base, flags.head]
      .filter(Boolean)
      .map((s) => basename((s ?? '').replace(/^host:/, '')).replace(/\.(app|apk)\/?$/, ''))
      .join(',');
  const passthrough = (
    [
      'pairs',
      'runs',
      'warmup',
      'device',
      'video',
      'queue',
      'deadline',
      'compile',
      'profile-pairs',
      'why',
      'metro',
    ] as const
  ).flatMap((k) => {
    const v = flags[k];
    return v ? [`--${k}`, v] : [];
  });
  // Symbol files: a host: one is named as it is; a local one, given or found beside a local build, goes over.
  for (const role of ['base', 'head'] as const) {
    const spec = flags[role];
    const local = flags.profile && spec && !/^(host|installed):/.test(spec) ? resolve(spec) : undefined;
    const found = local ? await symbolFiles(local) : {};
    for (const [k, v] of [
      [`${role}-map`, flags[`${role}-map`] ?? found.map],
      [`${role}-mapping`, flags[`${role}-mapping`] ?? found.r8],
    ] as const) {
      if (v)
        sent.push(`--${k}`, v.startsWith('host:') ? v.slice('host:'.length) : await sendArtifact(host, resolve(v)));
    }
  }
  const platform = platformOf(flags, [flags.base, flags.head]);
  const fetched = await runRemote(host, {
    id,
    bench: file,
    args: (benchPath) => [
      command,
      benchPath,
      ...sent,
      '--id',
      id,
      '--labels',
      labels,
      '--platform',
      platform,
      ...(flags.case ?? []).flatMap((c) => ['--case', c]),
      ...passthrough,
      ...(flags['fail-on-regression'] ? ['--fail-on-regression'] : []),
      ...(flags['side-by-side'] ? ['--side-by-side'] : []),
      ...(flags.quick ? ['--quick'] : []),
      ...(flags.resume ? ['--resume'] : []),
      ...(flags.profile ? ['--profile'] : []),
    ],
  });
  if (!fetched) return;
  const { dir, experiment } = await loadExperiment(id);
  experiment.invocation = { argv: process.argv.slice(2), cwd: process.cwd() };
  await saveExperiment(dir, experiment);
  out(flags.json ? JSON.stringify(experiment, null, 2) : summary(experiment));
}

async function measure(command: 'bench' | 'check', file: string | undefined, flags: Flags): Promise<void> {
  if (!file)
    throw new Error(`usage: doubletake ${command} <file> ${command === 'bench' ? '--base <app> ' : ''}--head <app>`);
  if (!flags.head || (command === 'bench' && !flags.base))
    throw new Error(`${command} needs ${command === 'bench' ? '--base and ' : ''}--head`);
  if (flags.id !== undefined) jobId(flags.id);
  if (flags.detach) {
    const id = flags.id ?? newId('exp');
    const args = process.argv.slice(2).filter((a) => a !== '--detach');
    await detach([...args, '--id', id, ...(flags.json ? [] : ['--json'])], id);
    return out(flags.json ? JSON.stringify({ id, state: 'running' }) : `${id}: running · doubletake progress ${id}`);
  }
  const id = flags.id ?? newId('exp');
  if (flags.resume && (!flags.id || command !== 'bench'))
    throw new Error('--resume continues a bench: give its --id (the run that stopped with exit 7)');
  const dir = flags.resume ? await resumeDir(id) : await claimExperiment(id, process.env[CLAIM_ENV]);
  // On a host, the client that sent this run proves it owns the experiment with its token before fetching it.
  const owner = process.env[OWNER_ENV];
  if (owner) await writeFile(join(dir, OWNER_FILE), owner);
  if (flags.host) return remote(command, file, flags.host, { ...flags, id });
  const loaded = await loadBench(file);
  const cases = selectCases(loaded, flags.case, flags.quick);
  if (flags.quick && !flags.case?.length && Object.keys(loaded.cases).length > 1)
    process.stderr.write(
      `quick: 1 of ${Object.keys(loaded.cases).length} cases (${cases[0]}); run without --quick for all\n`,
    );
  const platform = platformOf(flags, [flags.base, flags.head]);
  if (flags.compile && platform !== 'android') throw new Error('--compile is for Android (ART) builds');
  const device = await openDevice(platform, flags.device);
  const [baseLabel, headLabel] = flags.labels?.split(',') ?? [];
  let head = await variant(device, 'head', flags.head, headLabel);
  let base = command === 'bench' && flags.base ? await variant(device, 'base', flags.base, baseLabel) : head;
  // Before --side-by-side swaps the builds for copies: the maps sit beside the originals.
  const symbols = {
    base: await symbolFiles(base.artifact, flags['base-map'], flags['base-mapping']),
    head: await symbolFiles(head.artifact, flags['head-map'], flags['head-mapping']),
  };
  if (flags['side-by-side'] && command === 'bench' && base.appId === head.appId && base.artifact && head.artifact) {
    // Both sides get the same treatment: a copy under a new id, its own container, the same signing.
    if (!device.clone) throw new Error('--side-by-side needs a clone of the build under another id: iOS only');
    const opens = cases.filter((name) =>
      allSteps([...(loaded.cases[name]?.setup ?? []), ...(loaded.cases[name]?.run ?? [])]).some(
        (s) => typeof s === 'object' && 'open' in s,
      ),
    );
    if (opens.length)
      throw new Error(
        `--side-by-side: both copies claim the same URL schemes, so deep links (${opens.join(', ')}) could open either`,
      );
    const copy = async (v: Variant, suffix: string) => ({
      ...v,
      appId: `${v.appId}.doubletake${suffix}`,
      artifact: await device.clone?.(v.artifact ?? '', `${v.appId}.doubletake${suffix}`, join(dir, suffix)),
    });
    [base, head] = await Promise.all([copy(base, 'base'), copy(head, 'head')]);
    // Fresh containers: an earlier experiment's copies keep their data across installs.
    for (const v of [base, head]) {
      await device.uninstall(v.appId);
      if (await device.isInstalled(v.appId))
        throw new Error(`could not uninstall ${v.appId}: its old container would carry over`);
    }
  }
  const pairs = flags.pairs === undefined || flags.pairs === 'auto' ? 'auto' : (int(flags.pairs, 'pairs') ?? 0);
  const runs = int(flags.runs, 'runs');
  const warmup = int(flags.warmup, 'warmup') ?? 1;
  // --resume: the stopped experiment goes on; its finished and refused cases stay, its cut series continue from
  // their pairs (series.json), and its cases not run start fresh.
  const before = flags.resume ? (await loadExperiment(dir + '/result.json')).experiment : undefined;
  const states = before ? await readSeriesStates(dir) : undefined;
  if (before && before.variants.map((v) => v.appId).join() !== [base.appId, head.appId].join())
    throw new Error(
      `--resume ${id}: it compared ${before.variants.map((v) => v.appId).join(' and ')}, not these builds`,
    );
  const experiment: Experiment = before
    ? {
        ...before,
        series: before.series.filter((x) => !states?.[x.case]),
        incomplete: undefined,
        stopped_by: undefined,
        decided: false,
        invocation: { argv: process.argv.slice(2), cwd: process.cwd() },
      }
    : {
        schema: 'doubletake.experiment.v1',
        id,
        kind: command === 'bench' ? 'experiment' : 'check',
        created: new Date().toISOString(),
        file: basename(file),
        comparison: 'builds',
        device: { platform, name: device.name, os: device.os, id: device.id, host: await hostLine() },
        variants: command === 'bench' ? [base, head] : [head],
        plan: {
          pairs,
          runs: runs ?? loaded.runs ?? 3,
          warmup_runs: warmup,
          warmup_blocks: 1,
          order: 'ABBA',
          install: base.appId === head.appId ? 'sequential' : 'side-by-side',
          ...(platform === 'android' && { compile: { mode: compileMode(flags.compile), read: {} } }),
        },
        decided: false,
        series: [],
        checks: [],
        warnings: [],
        invocation: { argv: process.argv.slice(2), cwd: process.cwd() },
      };
  log(`doubletake ${id}: ${device.name} (${device.os}), ${cases.length} case(s), results in ${dir}`);
  const queue = { budgetMs: flags.queue ? ms(flags.queue) : 30 * 60_000, waitedMs: 0 };
  if (flags.why !== undefined && flags.why !== 'auto' && flags.why !== 'off')
    throw new Error(`--why is auto or off, not ${flags.why}`);
  const settings = { pairs: int(flags['profile-pairs'], 'profile-pairs') ?? 6, metro: flags.metro, symbols };
  if (settings.pairs < 1 && (flags.profile || (command === 'bench' && flags.why !== 'off')))
    throw new Error('--profile-pairs must be at least 1 (a bench profiles moved cases unless --why off)');
  const profile = flags.profile ? settings : undefined;
  const autoProfile = command === 'bench' && !flags.profile && flags.why !== 'off' ? settings : undefined;
  const common = {
    device,
    bench: loaded,
    file: resolve(file),
    cases,
    head,
    runs,
    dir,
    experiment,
    log,
    queue,
    profile,
  };
  if (flags.video && !cases.includes(flags.video))
    throw new Error(`--video ${flags.video}: no such case (${cases.join(', ')})`);
  const done =
    command === 'bench'
      ? await runBench({
          ...common,
          base,
          pairs,
          warmup,
          video: flags.video,
          autoProfile,
          ...(flags.deadline && { deadline: Date.now() + ms(flags.deadline) }),
          ...(states && { resume: states }),
        })
      : await runCheck(common);
  out(flags.json ? JSON.stringify(done, null, 2) : summary(done));
  if (done.checks.some((c) => c.refused[loaded.cases[c.case]?.primary ?? '']) || done.refused_cases?.length)
    process.exitCode = 4;
  else if (flags['fail-on-regression'] && done.series.some((s) => s.primary.verdict_kind === 'worse'))
    process.exitCode = 6;
  else if (done.stopped_by === 'host') process.exitCode = 7;
  else if (command === 'bench' && !done.decided && !(pairs === 0 && profile)) process.exitCode = 5;
}

async function report(ref: string | undefined, flags: Flags): Promise<void> {
  const { dir, experiment } = await loadExperiment(ref ?? 'latest');
  const format = flags.comment ? 'md' : (flags.format ?? 'text');
  const body =
    format === 'json' ? JSON.stringify(experiment, null, 2) : format === 'md' ? card(experiment) : summary(experiment);
  if (!flags.comment) return out(body);
  const file = join(dir, 'card.md');
  await writeFile(file, `${body}\n`);
  const repo = flags.repo ? ['--repo', flags.repo] : [];
  // gh refuses alt text on a video attachment.
  const video = experiment.video ? ['--attach', join(dir, experiment.video)] : [];
  const result = await run('gh', ['pr', 'comment', flags.comment, ...repo, '--body-file', file, ...video]);
  out(result.stdout.trim());
}

async function timeline(ref: string | undefined, flags: Flags): Promise<void> {
  const { dir, experiment } = await loadExperiment(ref ?? 'latest');
  const all = timelines(experiment, await readLaunches(dir)).filter(
    (t) => !flags.case?.length || flags.case.includes(t.case),
  );
  if (!all.length)
    throw new Error(
      `${experiment.id} has no measured launch case (experiments from before timelines do not say which runs were launches)`,
    );
  const folder = flags.out ? resolve(flags.out) : dir;
  await mkdir(folder, { recursive: true });
  const files: string[] = [];
  for (const t of all) {
    const file = join(folder, `timeline-${t.case.replace(/[^\w-]+/g, '_')}.svg`);
    await writeFile(file, `${timelineSvg(t)}\n`);
    files.push(file);
  }
  if (flags.format === 'json') return out(JSON.stringify(all, null, 2));
  out(`${all.map((t) => timelineText(t, experiment.device.platform)).join('\n\n')}\n\nSVG: ${files.join(', ')}`);
}

async function look(flags: Flags): Promise<void> {
  const platform = platformOf(flags, []);
  const device = await openDevice(platform, flags.device);
  const png = resolve(flags.out ?? join(home(), 'look', `${new Date().toISOString().replaceAll(':', '-')}.png`));
  await mkdir(dirname(png), { recursive: true });
  const { elements, system } = await device.look(png);
  const unit = platform === 'ios' ? 'points' : 'pixels';
  if (flags.json) return out(JSON.stringify({ screenshot: png, unit, system: system ?? false, elements }, null, 2));
  const named = elements.filter((e) => e.label || e.id);
  const where = (e: (typeof elements)[number]) =>
    [e.frame.x, e.frame.y, e.frame.w, e.frame.h].map(Math.round).join(',');
  out(
    [
      png,
      ...(system ? ['a system prompt is in front'] : []),
      ...named.map((e) => `${e.type} ${JSON.stringify(e.label)}${e.id ? ` #${e.id}` : ''} at ${where(e)} (${unit})`),
    ].join('\n'),
  );
}

async function queryRuns(ref: string | undefined, flags: Flags): Promise<void> {
  const { dir } = await loadExperiment(ref ?? 'latest');
  out(JSON.stringify(await query(dir, { cases: flags.case, metric: flags.metric }), null, flags.json ? 2 : undefined));
}

async function jobProgress(id: string | undefined, flags: Flags): Promise<void> {
  if (!id) throw new Error('usage: doubletake progress <experiment id>');
  const p = await progress(id);
  if (flags.json) return out(JSON.stringify(p, null, 2));
  const exit = p.exit === undefined ? '' : ` (exit ${p.exit})`;
  out(
    [`${p.id}: ${p.state}${exit}`, ...p.log, ...(p.state === 'done' ? ['', `doubletake report ${p.id}`] : [])].join(
      '\n',
    ),
  );
}

async function openTrace(ref: string | undefined, flags: Flags): Promise<void> {
  const { dir, experiment } = await loadExperiment(ref ?? 'latest');
  const { trace, runs, unplaced, traces, missing, profiles, notes: more } = await openExperiment(dir, experiment);
  const file = flags.out ? resolve(flags.out) : join(dir, 'timeline.pftrace');
  await writeFile(file, trace);
  const notes = [
    traces ? `${traces} Android input trace${traces === 1 ? '' : 's'}` : '',
    missing.length
      ? `${missing.length} kept trace${missing.length === 1 ? '' : 's'} missing (${missing.join(', ')})`
      : '',
    unplaced
      ? `${unplaced} run${unplaced === 1 ? '' : 's'} without a capture left out: the device's wall clock moved between captures`
      : '',
    profiles ? `${profiles} profiled run${profiles === 1 ? '' : 's'} of simpleperf samples` : '',
    ...more,
  ].filter(Boolean);
  out(`${file}: ${runs} runs${notes.map((n) => `, ${n}`).join('')} · open it at https://ui.perfetto.dev`);
}

async function why(ref: string | undefined, flags: Flags): Promise<void> {
  const { dir, experiment } = await loadExperiment(ref ?? 'latest');
  const text = await readFile(join(dir, 'blocks.ndjson'), 'utf8').catch(() => '');
  const blocks = text
    .split('\n')
    .filter(Boolean)
    .map((l): unknown => JSON.parse(l))
    .filter(isBlockLoad);
  if (!experiment.series.length && !experiment.refused_cases?.length)
    throw new Error(`${experiment.id} has no compared case: why explains a bench`);
  const result = whyOf(experiment, blocks, flags.case);
  out(flags.format === 'json' ? JSON.stringify(result, null, 2) : whyText(result));
}

async function bundle(files: (string | undefined)[]): Promise<void> {
  const [headJs, headMap, baseJs, baseMap] = files;
  if (!headJs || !headMap || (baseJs && !baseMap))
    throw new Error('usage: doubletake bundle <bundle.js> <bundle.js.map> [<base.js> <base.js.map>]');
  const head = await readBundle(headJs, headMap);
  const base = baseJs && baseMap ? await readBundle(baseJs, baseMap) : undefined;
  const root = base ? appRoot(head, base) : appRoot(head);
  for (const stats of base ? [head, base] : [head]) groupAppCode(stats, root);
  out(bundleReport(head, base));
}

async function status(): Promise<void> {
  const tools: [string, string, string][] = [
    ['xcrun', 'xcrun', 'iOS Simulator (simctl)'],
    ['python3', '/usr/bin/python3', 'iOS process start times'],
    ['adb', 'adb', 'Android'],
    ['ffmpeg', ffmpegPath(), 'launch.visual and side-by-side video'],
    ['ffprobe', ffprobePath(), 'the frame times of recordings'],
    ['axe', 'axe', 'taps and swipes on the iOS Simulator'],
    ['maestro', 'maestro', 'maestro steps, and Android taps on an element'],
  ];
  out(`doubletake ${pkg.version} · ${await hostLine()}`);
  for (const [name, cmd, what] of tools) out(`  ${(await which(cmd)) ? '✓' : '✗'} ${name.padEnd(8)} ${what}`);
  if (await which('xcrun')) {
    const sims = (await listSimulators()).filter((s) => s.state === 'Booted');
    out(
      `  simulators booted: ${sims.length ? sims.map((s) => `${s.name} (${s.runtime}, ${s.udid})`).join(', ') : 'none'}`,
    );
  }
  if (await which('adb')) {
    const devices = (await run('adb', ['devices'], { check: false })).stdout
      .split('\n')
      .slice(1)
      .filter((l) => l.includes('\tdevice'));
    out(`  android devices: ${devices.length ? devices.map((l) => l.split('\t')[0]).join(', ') : 'none'}`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true, strict: true });
  const flags: Flags = values;
  const [command, arg, ...rest] = positionals;
  if (flags.version) return out(pkg.version);
  if (flags.help || !command) return out(USAGE);
  if (command === 'bench' || command === 'check') return measure(command, arg, flags);
  if (command === 'report') return report(arg, flags);
  if (command === 'timeline') return timeline(arg, flags);
  if (command === 'open') return openTrace(arg, flags);
  if (command === 'look') return look(flags);
  if (command === 'query') return queryRuns(arg, flags);
  if (command === 'progress') return jobProgress(arg, flags);
  if (command === 'why') return why(arg, flags);
  if (command === 'status') return status();
  if (command === 'mcp') return serve({ host: flags.host, init: flags['host-init'] });
  if (command === 'bundle') return bundle([arg, ...rest]);
  throw new Error(`unknown command ${command}\n\n${USAGE}`);
}

main().catch((error: unknown) => {
  if (error instanceof Refusal) {
    log(`refused (${error.validator}): ${error.message}`);
    process.exitCode = 4;
    return;
  }
  log(`doubletake: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
