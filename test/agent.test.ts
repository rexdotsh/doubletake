import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUiDump } from '../src/android.ts';
import { find } from '../src/axe.ts';
import { checkAppId } from '../src/device.ts';
import { detach, jobId, progress } from '../src/jobs.ts';
import { TOOLS, toolResult } from '../src/mcp.ts';
import { queryRuns } from '../src/query.ts';
import { remotePlan } from '../src/remote.ts';
import { claimExperiment, reserveExperiment } from '../src/store.ts';

test('uiautomator dump: class, text or content-desc, resource id, pixel bounds and nesting', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
<node index="0" text="Buy &amp; go" resource-id="app:id/buy" class="android.widget.Button" content-desc="" bounds="[40,200][540,320]" />
<node index="1" text="" resource-id="" class="android.view.View" content-desc="Close" bounds="[960,40][1040,120]" />
</node></hierarchy>`;
  expect(parseUiDump(xml)).toEqual([
    {
      type: 'FrameLayout',
      label: '',
      id: '',
      frame: { x: 0, y: 0, w: 1080, h: 2400 },
      prompt: false,
      parent: undefined,
    },
    {
      type: 'Button',
      label: 'Buy & go',
      id: 'app:id/buy',
      frame: { x: 40, y: 200, w: 500, h: 120 },
      prompt: false,
      parent: 0,
    },
    { type: 'View', label: 'Close', id: '', frame: { x: 960, y: 40, w: 80, h: 80 }, prompt: false, parent: 0 },
  ]);
});

test('query keeps one metric, its value or refusal, and filters cases', () => {
  const runs = [
    {
      case: 'tap',
      block: 'p1',
      role: 'head',
      run: 0,
      warmup: false,
      values: { 'cpu.time': 90, 'interaction.p50': 30 },
      refused: { 'frames.p90': 'NotOnThisPlatform: …' },
    },
    { case: 'cold', block: 'p1', role: 'head', run: 0, values: { 'cpu.time': 400 }, refused: {} },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n');
  expect(queryRuns(runs, { cases: ['tap'], metric: 'interaction.p50' })).toEqual([
    { case: 'tap', block: 'p1', role: 'head', run: 0, warmup: false, values: { 'interaction.p50': 30 }, refused: {} },
  ]);
  expect(queryRuns(runs, {}).map((r) => r.values['cpu.time'])).toEqual([90, 400]);
});

test('a detached job reads running, lost, done or failed from its files', async () => {
  const home = await mkdtemp(join(tmpdir(), 'doubletake-jobs-'));
  process.env.DOUBLETAKE_HOME = home;
  const jobs = join(home, 'jobs');
  // A live process whose command line names the job, as the detached shell's does.
  const shell = spawn('sh', ['-c', 'sleep 30', join(jobs, 'exp_a')], { stdio: 'ignore' });
  try {
    await mkdir(jobs, { recursive: true });
    await writeFile(join(jobs, 'exp_a.json'), JSON.stringify({ id: 'exp_a', pid: shell.pid }));
    await writeFile(join(jobs, 'exp_a.log'), 'one\ntwo\n');
    expect(await progress('exp_a')).toMatchObject({ state: 'running', log: ['one', 'two'] });
    // A pid that is alive but runs something else (recycled) is not the job.
    await writeFile(join(jobs, 'exp_b.json'), JSON.stringify({ id: 'exp_b', pid: process.pid }));
    expect((await progress('exp_b')).state).toBe('lost');
    await writeFile(join(jobs, 'exp_a.exit'), '5\n');
    await writeFile(join(jobs, 'exp_a.out'), JSON.stringify({ id: 'exp_a', decided: false }));
    expect(await progress('exp_a')).toMatchObject({ state: 'done', exit: 5, experiment: { id: 'exp_a' } });
    for (const code of ['1', '127', '143', '255']) {
      await writeFile(join(jobs, 'exp_a.exit'), `${code}\n`);
      expect((await progress('exp_a')).state).toBe('failed');
    }
    expect(progress('exp_none')).rejects.toThrow('no detached job');
  } finally {
    shell.kill();
    delete process.env.DOUBLETAKE_HOME;
    await rm(home, { recursive: true, force: true });
  }
});

test('ids that could name another path, a reused id and an injected app id are refused', async () => {
  for (const id of ['../x', 'a/b', '', 'exp a', 'x'.repeat(65)])
    expect(() => jobId(id)).toThrow('not an experiment id');
  expect(progress('../../etc/passwd')).rejects.toThrow('not an experiment id');
  const home = await mkdtemp(join(tmpdir(), 'doubletake-jobs-'));
  process.env.DOUBLETAKE_HOME = home;
  try {
    await mkdir(join(home, 'jobs'), { recursive: true });
    await writeFile(join(home, 'jobs', 'exp_dup.json'), '{}');
    expect(detach(['bench'], 'exp_dup')).rejects.toThrow('job exp_dup exists already');
    await mkdir(join(home, 'experiments', 'exp_old'), { recursive: true });
    expect(detach(['bench'], 'exp_old')).rejects.toThrow('experiment exp_old exists already');
  } finally {
    delete process.env.DOUBLETAKE_HOME;
    await rm(home, { recursive: true, force: true });
  }
  expect(checkAppId('dev.doubletake.sample')).toBe('dev.doubletake.sample');
  for (const id of ['x; rm -rf /', 'a b', '$(id)', '-n', '']) expect(() => checkAppId(id)).toThrow('not an app id');
});

test('a tool result: stdout JSON as structuredContent, even beside stderr on a refusal; only the server’s image', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubletake-look-'));
  try {
    const png = join(dir, 'x.png');
    await writeFile(png, Buffer.from([0x89, 0x50]));
    const look = await toolResult({
      out: JSON.stringify({ screenshot: png, elements: [] }),
      err: '',
      error: false,
      image: png,
    });
    expect(look.structuredContent).toEqual({ screenshot: png, elements: [] });
    expect(look.content[1]).toEqual({ type: 'image', data: 'iVA=', mimeType: 'image/png' });
    // A screenshot path inside some other tool's JSON (a report) is never read.
    const report = await toolResult({ out: JSON.stringify({ screenshot: '/etc/hosts' }), err: '', error: false });
    expect(report.content).toHaveLength(1);
    // A refused check (exit 4) prints its record on stdout and the refusal on stderr: the record stays structured.
    const refused = await toolResult({
      out: '{"id":"exp_1","series":[]}',
      err: 'refused (Background): busy',
      error: false,
    });
    expect(refused.structuredContent).toEqual({ id: 'exp_1', series: [] });
    const failed = await toolResult({ out: '', err: 'doubletake: no such file', error: true });
    expect(failed.content).toEqual([{ type: 'text', text: 'doubletake: no such file' }]);
    expect((await toolResult({ out: '[{"case":"a"}]', err: '', error: false })).structuredContent).toEqual({
      rows: [{ case: 'a' }],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an experiment id is claimed once, atomically, by whichever run gets there first; a reservation by its token only', async () => {
  const home = await mkdtemp(join(tmpdir(), 'doubletake-claim-'));
  process.env.DOUBLETAKE_HOME = home;
  try {
    const racers = await Promise.allSettled(Array.from({ length: 8 }, () => claimExperiment('exp_race')));
    expect(racers.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const token = await reserveExperiment('exp_job');
    expect(claimExperiment('exp_job')).rejects.toThrow('exists already');
    expect(claimExperiment('exp_job', 'not-the-token')).rejects.toThrow('exists already');
    const consumers = await Promise.allSettled([claimExperiment('exp_job', token), claimExperiment('exp_job', token)]);
    expect(consumers.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(claimExperiment('exp_job', token)).rejects.toThrow('exists already');
  } finally {
    delete process.env.DOUBLETAKE_HOME;
    await rm(home, { recursive: true, force: true });
  }
});

test('MCP tools that write files take no output path: the server owns where they go', () => {
  for (const name of ['look', 'open', 'timeline'])
    expect(Object.keys(TOOLS.find((t) => t.name === name)?.flags ?? {})).not.toContain('out');
});

test('each --host client gets its own remote work dir, and fetches the experiment only with its owner token', () => {
  const a = remotePlan('exp_same', 'aaaa');
  const b = remotePlan('exp_same', 'bbbb');
  expect(a.work).not.toBe(b.work);
  expect(a.work).toBe('.doubletake/runs/exp_same-aaaa');
  expect(a.fetch).toContain(`"$(cat 'exp_same/.owner' 2>/dev/null)" = 'aaaa' ] && `);
  expect(b.fetch).toContain(`= 'bbbb' ] && `);
});

test('an Android node with both text and a content description matches either', () => {
  const xml =
    '<hierarchy rotation="0"><node index="0" text="Buy" resource-id="" class="android.widget.Button" content-desc="Buy pack" bounds="[0,0][100,50]" /></hierarchy>';
  const elements = parseUiDump(xml);
  expect(find(elements, { label: 'Buy' })).toHaveLength(1);
  expect(find(elements, { label: 'Buy pack' })).toHaveLength(1);
});
