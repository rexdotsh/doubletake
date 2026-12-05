import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import pkg from '../package.json' with { type: 'json' };
import { home } from './store.ts';
import { isRecord } from './util.ts';

// A stdio MCP server whose tools are the CLI's commands: same names, same flags, the CLI's own output, and its
// JSON as structuredContent where the command prints JSON. Each call runs the CLI as a child. A bench runs
// detached (`bench --detach`): the call returns `{ id, state }` at once and `progress` follows it, so no client
// times out on a bench that takes minutes.

type Tool = {
  name: string;
  description: string;
  flags: Record<string, string>;
  positional?: string;
  /** Flags the server always passes. */
  fixed?: string[];
};

export const TOOLS: Tool[] = [
  {
    name: 'status',
    description: 'What this machine can measure: simulators, emulators, ffmpeg, axe, maestro.',
    flags: {},
  },
  {
    name: 'check',
    description: 'Run each case of a bench file once on one build: does it work, what does it read?',
    positional: 'file',
    flags: {
      head: 'the build: .app, .apk or installed:<id>',
      case: 'only this case',
      quick: "true: only the bench file's first case (unless case is given)",
      platform: 'ios or android',
      device: 'udid, name or serial',
      profile: 'true: one profiled run per case after the check',
      compile: 'Android ART state: speed-profile (default), verify, speed or none',
    },
  },
  {
    name: 'bench',
    description:
      'Start an A/B of two builds in alternating pairs, a verdict per case. Runs in the background (minutes): returns { id, state: "running" } at once; follow it with progress, read it with report.',
    fixed: ['--detach', '--json'],
    positional: 'file',
    flags: {
      base: 'the before build',
      head: 'the after build',
      case: 'only this case',
      quick: "true: only the bench file's first case (unless case is given)",
      pairs: 'auto or a number',
      runs: 'measured runs per block',
      labels: 'base,head names',
      platform: 'ios or android',
      device: 'udid, name or serial',
      video: 'film this case side by side',
      compile: 'Android ART state per block: speed-profile (default), verify, speed or none',
      profile: 'true: profiled pairs after the timed ones (native and, where it can, JS)',
      'profile-pairs': 'profiled pairs per case (default 6)',
      why: 'auto (default): profile the cases whose primary moved; off: only with profile',
    },
  },
  {
    name: 'progress',
    description:
      'A bench started by bench: state (running, done, failed, lost), exit code, its last log lines and, once done, the experiment record.',
    positional: 'experiment',
    fixed: ['--json'],
    flags: {},
  },
  {
    name: 'look',
    description:
      'What is on screen now: a screenshot (image) and the accessibility tree (type, label, id, frame; points on iOS, pixels on Android), to find what to tap.',
    fixed: ['--json'],
    flags: { platform: 'ios or android', device: 'udid, name or serial' },
  },
  {
    name: 'query',
    description:
      "An experiment's runs as rows: case, block, side, run, warm-up, values and refusals (one metric with metric).",
    positional: 'experiment',
    fixed: ['--json'],
    flags: { case: 'only this case', metric: 'only this metric' },
  },
  {
    name: 'open',
    description:
      'Write one Perfetto trace of an experiment (blocks, runs, marks, phases, taps, CPU; Android device traces) for ui.perfetto.dev.',
    positional: 'experiment',
    flags: {},
  },
  {
    name: 'report',
    description: 'An experiment as text, the markdown PR card (format md) or JSON.',
    positional: 'experiment',
    flags: { format: 'text, md or json' },
  },
  {
    name: 'timeline',
    description:
      "An experiment's launch timelines: each launch's marks, the median waterfall per side, each phase's A/B, and an SVG per case.",
    positional: 'experiment',
    flags: { case: 'only this case', format: 'text or json' },
  },
  {
    name: 'why',
    description:
      "What moved with each case's primary (phases, threads, profile functions, renders, requests, frames, host load), ranked, with the record behind each, and the commands to run next.",
    positional: 'experiment',
    flags: { case: 'only this case', format: 'text or json' },
  },
];

function schema(tool: Tool) {
  const properties: Record<string, { type: 'string'; description: string }> = {};
  if (tool.positional)
    properties[tool.positional] = {
      type: 'string',
      description: tool.positional === 'file' ? 'path of the bench file' : 'experiment id, or latest',
    };
  for (const [flag, description] of Object.entries(tool.flags)) properties[flag] = { type: 'string', description };
  return { type: 'object', properties, required: tool.positional === 'file' ? ['file'] : [] };
}

function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1] ?? '', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('close', (code) => resolve({ code: code ?? 1, out, err: err.split('\n').slice(-20).join('\n') }));
  });
}

// One device-driving command at a time: two benches on one simulator would install over and stop each other.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

/** The server's own --host and --host-init: trusted configuration, never a tool's input. */
export type ServerHost = { host?: string; init?: string };

async function call(
  name: string,
  input: Record<string, unknown>,
  server: ServerHost,
): Promise<{ out: string; err: string; error: boolean; image?: string }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { out: '', err: `unknown tool ${name}`, error: true };
  const args: string[] = [name];
  const text = (key: string) => {
    const v = input[key];
    return typeof v === 'string' ? v : undefined;
  };
  const positional = tool.positional ? text(tool.positional) : undefined;
  // Over MCP an experiment is an id (or latest), never a path to a file.
  if (tool.positional === 'experiment' && positional !== undefined && !/^[\w-]{1,64}$/.test(positional))
    return { out: '', err: `not an experiment id: ${JSON.stringify(positional)}`, error: true };
  if (positional) args.push(positional);
  for (const flag of Object.keys(tool.flags)) {
    const v = text(flag);
    if (flag === 'profile' || flag === 'quick') {
      if (v === 'true') args.push(`--${flag}`);
    } else if (v) args.push(`--${flag}`, v);
  }
  if (name === 'check') args.push('--json');
  args.push(...(tool.fixed ?? []));
  if ((name === 'check' || name === 'bench') && server.host)
    args.push('--host', server.host, ...(server.init ? ['--host-init', server.init] : []));
  // Output paths are the server's: look's screenshot (the only file returned as an image); open and timeline
  // write into the experiment.
  const image = name === 'look' ? join(home(), 'look', `mcp-${randomBytes(6).toString('hex')}.png`) : undefined;
  if (image) args.push('--out', image);
  const { code, out, err } = name === 'check' ? await serialized(() => cli(args)) : await cli(args);
  // Exit 4 (refused) and 5 (undecided) still print a full result.
  return { out: out.trim(), err: err.trim(), error: ![0, 4, 5].includes(code), image };
}

/**
 * The tool result: the CLI's stdout (with its stderr's tail on an error), stdout's JSON as structuredContent,
 * and `image`, the screenshot the server asked look for (never a path from the output).
 */
export async function toolResult(r: { out: string; err: string; error: boolean; image?: string }) {
  let structured: unknown;
  try {
    structured = JSON.parse(r.out);
  } catch {
    structured = undefined;
  }
  const text = r.error && r.err ? `${r.out}\n${r.err}`.trim() : r.out;
  const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
    { type: 'text', text },
  ];
  if (r.image && !r.error)
    content.push({ type: 'image', data: (await readFile(r.image)).toString('base64'), mimeType: 'image/png' });
  // structuredContent is an object; a list (query's rows) goes under `rows`.
  const object = Array.isArray(structured) ? { rows: structured } : isRecord(structured) ? structured : undefined;
  return { content, ...(object && { structuredContent: object }), isError: r.error };
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

export function serve(server: ServerHost = {}): void {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`,
      );
      return;
    }
    if (!isRecord(message) || message.id === undefined) return;
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    if (method === 'initialize')
      reply(id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'doubletake', version: pkg.version },
      });
    else if (method === 'ping') reply(id, {});
    else if (method === 'tools/list')
      reply(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: schema(t) })) });
    else if (method === 'tools/call') {
      const input = isRecord(params.arguments) ? params.arguments : {};
      void call(String(params.name), input, server)
        .then(toolResult)
        .then((r) => reply(id, r));
    } else
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${String(method)}` } })}\n`,
      );
  });
}
