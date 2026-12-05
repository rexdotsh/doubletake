import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { home } from './store.ts';
import { isRecord } from './util.ts';

// A bench or check left running in the background (`--detach`): a shell runs the CLI with its output in
// ~/.doubletake/jobs/<id>.{out,log} and writes its exit code to <id>.exit, so the job outlives whoever started
// it (an MCP server, a terminal). The job's id is its experiment's.

const dir = () => join(home(), 'jobs');

/** Starts `doubletake <args>` in the background under the experiment id `id`. */
export async function detach(args: readonly string[], id: string): Promise<void> {
  await mkdir(dir(), { recursive: true });
  const base = join(dir(), id);
  const child = spawn(
    'sh',
    ['-c', '"$@" >"$0.out" 2>"$0.log"; echo $? >"$0.exit"', base, process.execPath, process.argv[1] ?? '', ...args],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
  await writeFile(
    `${base}.json`,
    `${JSON.stringify({ id, pid: child.pid, args, started: new Date().toISOString() })}\n`,
  );
}

export type Progress = {
  id: string;
  /** done: exited (exit 0, 4, 5 or 6: see the CLI's exit codes); failed: exit 1; lost: gone without an exit code. */
  state: 'running' | 'done' | 'failed' | 'lost';
  exit?: number;
  started?: string;
  /** The last lines the job logged. */
  log: string[];
  /** The experiment record, once done. */
  experiment?: unknown;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The state of a detached job, from its files. */
export async function progress(id: string, lines = 20): Promise<Progress> {
  const base = join(dir(), id);
  const meta: unknown = JSON.parse(
    await readFile(`${base}.json`, 'utf8').catch(() => {
      throw new Error(`no detached job ${id} (in ${dir()})`);
    }),
  );
  const pid = isRecord(meta) && typeof meta.pid === 'number' ? meta.pid : 0;
  const started = isRecord(meta) && typeof meta.started === 'string' ? meta.started : undefined;
  const log = (await readFile(`${base}.log`, 'utf8').catch(() => '')).trimEnd().split('\n').slice(-lines);
  const exitText = (await readFile(`${base}.exit`, 'utf8').catch(() => '')).trim();
  if (!exitText) return { id, state: pid && alive(pid) ? 'running' : 'lost', started, log };
  const exit = Number(exitText);
  const out = (await readFile(`${base}.out`, 'utf8').catch(() => '')).trim();
  let experiment: unknown;
  try {
    experiment = out ? JSON.parse(out) : undefined;
  } catch {
    experiment = undefined;
  }
  return { id, state: exit === 1 ? 'failed' : 'done', exit, started, log, experiment };
}
