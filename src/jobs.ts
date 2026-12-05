import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './sh.ts';
import { experimentDir, home, reserveExperiment } from './store.ts';
import { isRecord } from './util.ts';

// A bench or check left running in the background (`--detach`): a shell runs the CLI with its output in
// ~/.doubletake/jobs/<id>.{out,log} and, when it ends, writes its exit code to <id>.exit (through a rename, so
// a reader never sees half of it). The job outlives whoever started it (an MCP server, a terminal). Its id is
// its experiment's.

const dir = () => join(home(), 'jobs');

/** An experiment or job id: letters, digits, `_` and `-`, so it can never name a path outside its folder. */
export function jobId(id: string): string {
  if (!/^[\w-]{1,64}$/.test(id)) throw new Error(`not an experiment id: ${JSON.stringify(id)}`);
  return id;
}

/**
 * Starts `doubletake <args>` in the background under `id`, which must be new: the experiment id is reserved
 * atomically for the worker, which consumes the reservation, and the job's files are created exclusively.
 */
export async function detach(args: readonly string[], id: string): Promise<void> {
  jobId(id);
  await mkdir(dir(), { recursive: true });
  const base = join(dir(), id);
  const token = await reserveExperiment(id);
  await writeFile(`${base}.json`, '', { flag: 'wx' }).catch(async () => {
    await rm(experimentDir(id), { recursive: true, force: true });
    throw new Error(`job ${id} exists already: pick another --id`);
  });
  const child = spawn(
    'sh',
    [
      '-c',
      '"$@" >"$0.out" 2>"$0.log"; echo $? >"$0.exit.tmp" && mv "$0.exit.tmp" "$0.exit"',
      base,
      process.execPath,
      process.argv[1] ?? '',
      ...args,
    ],
    { detached: true, stdio: 'ignore', env: { ...process.env, [CLAIM_ENV]: token } },
  );
  child.unref();
  await writeFile(
    `${base}.json`,
    `${JSON.stringify({ id, pid: child.pid, args, started: new Date().toISOString() })}\n`,
  );
}

/** Where a detached worker finds its parent's reservation token. */
export const CLAIM_ENV = 'DOUBLETAKE_CLAIM';

/** Exit codes of a run that finished: 0 done, 4 refused, 5 not every primary decided, 6 a regression. */
const FINISHED = new Set([0, 4, 5, 6]);

export type Progress = {
  id: string;
  /** done: exited with 0, 4, 5 or 6 (see the CLI's exit codes); failed: any other exit; lost: gone without one. */
  state: 'running' | 'done' | 'failed' | 'lost';
  exit?: number;
  started?: string;
  /** The last lines the job logged. */
  log: string[];
  /** The experiment record, once done. */
  experiment?: unknown;
};

/** Whether `pid` is still this job's shell: a recycled pid runs some other command line. */
async function running(pid: number, id: string): Promise<boolean> {
  if (!pid) return false;
  const { code, stdout } = await run('ps', ['-o', 'command=', '-p', String(pid)], { check: false });
  return code === 0 && stdout.includes(join(dir(), id));
}

/** The state of a detached job, from its files. */
export async function progress(id: string, lines = 20): Promise<Progress> {
  const base = join(dir(), jobId(id));
  const meta: unknown = JSON.parse(
    (await readFile(`${base}.json`, 'utf8').catch(() => {
      throw new Error(`no detached job ${id} (in ${dir()})`);
    })) || '{}',
  );
  const pid = isRecord(meta) && typeof meta.pid === 'number' ? meta.pid : 0;
  const started = isRecord(meta) && typeof meta.started === 'string' ? meta.started : undefined;
  const log = (await readFile(`${base}.log`, 'utf8').catch(() => '')).trimEnd().split('\n').slice(-lines);
  const exitText = (await readFile(`${base}.exit`, 'utf8').catch(() => '')).trim();
  if (!exitText) return { id, state: (await running(pid, id)) ? 'running' : 'lost', started, log };
  const exit = Number(exitText);
  if (!FINISHED.has(exit)) return { id, state: 'failed', exit, started, log };
  let experiment: unknown;
  try {
    experiment = JSON.parse(await readFile(`${base}.out`, 'utf8'));
  } catch {
    experiment = undefined;
  }
  return { id, state: 'done', exit, started, log, experiment };
}
