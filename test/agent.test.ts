import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUiDump } from '../src/android.ts';
import { progress } from '../src/jobs.ts';
import { toolResult } from '../src/mcp.ts';
import { queryRuns } from '../src/query.ts';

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
  try {
    const jobs = join(home, 'jobs');
    await Bun.write(join(jobs, 'exp_a.json'), JSON.stringify({ id: 'exp_a', pid: process.pid }));
    await writeFile(join(jobs, 'exp_a.log'), 'one\ntwo\n');
    expect(await progress('exp_a')).toMatchObject({ state: 'running', log: ['one', 'two'] });
    await writeFile(join(jobs, 'exp_b.json'), JSON.stringify({ id: 'exp_b', pid: 2 ** 22 + 7 }));
    expect((await progress('exp_b')).state).toBe('lost');
    await writeFile(join(jobs, 'exp_a.exit'), '5\n');
    await writeFile(join(jobs, 'exp_a.out'), JSON.stringify({ id: 'exp_a', decided: false }));
    expect(await progress('exp_a')).toMatchObject({ state: 'done', exit: 5, experiment: { id: 'exp_a' } });
    await writeFile(join(jobs, 'exp_a.exit'), '1\n');
    expect((await progress('exp_a')).state).toBe('failed');
    expect(progress('exp_none')).rejects.toThrow('no detached job');
  } finally {
    delete process.env.DOUBLETAKE_HOME;
    await rm(home, { recursive: true, force: true });
  }
});

test('a tool result carries JSON as structuredContent (a list under rows) and look’s screenshot as an image', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubletake-look-'));
  try {
    const png = join(dir, 'x.png');
    await writeFile(png, Buffer.from([0x89, 0x50]));
    const look = await toolResult(JSON.stringify({ screenshot: png, elements: [] }), false);
    expect(look.structuredContent).toEqual({ screenshot: png, elements: [] });
    expect(look.content[1]).toEqual({ type: 'image', data: 'iVA=', mimeType: 'image/png' });
    expect((await toolResult('[{"case":"a"}]', false)).structuredContent).toEqual({ rows: [{ case: 'a' }] });
    const text = await toolResult('a verdict, in words', false);
    expect(text.structuredContent).toBeUndefined();
    expect(text.content).toEqual([{ type: 'text', text: 'a verdict, in words' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
