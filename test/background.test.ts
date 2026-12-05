import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot } from '../src/host.ts';

const saved = { path: process.env.PATH, bg: process.env.DOUBLETAKE_IGNORE_BACKGROUND };
let dir = '';
afterEach(() => {
  process.env.PATH = saved.path;
  if (saved.bg === undefined) delete process.env.DOUBLETAKE_IGNORE_BACKGROUND;
  else process.env.DOUBLETAKE_IGNORE_BACKGROUND = saved.bg;
  rmSync(dir, { recursive: true, force: true });
});

/** A `ps` with two other processes: a build at background QoS (priority 4) and an app at 31. */
function fakePs() {
  dir = mkdtempSync(join(tmpdir(), 'dt-ps-'));
  writeFileSync(
    join(dir, 'ps'),
    `#!/bin/sh
case "$2" in
  pid=,ppid=,etime=,time=,command=) printf '  101     1 01:00 0:30.00 /usr/bin/java gradle\\n  202     1 01:00 0:10.00 /Apps/Sim app\\n' ;;
  pid=,comm=) printf '  101 /usr/bin/java\\n  202 /Apps/Sim\\n' ;;
  pid=,pri=) printf '  101   4\\n  202  31\\n' ;;
esac
`,
  );
  chmodSync(join(dir, 'ps'), 0o755);
  process.env.PATH = `${dir}:${saved.path}`;
}

test('DOUBLETAKE_IGNORE_BACKGROUND leaves background-QoS processes out of the busy count', async () => {
  fakePs();
  delete process.env.DOUBLETAKE_IGNORE_BACKGROUND;
  expect([...(await snapshot(() => false)).procs.keys()].toSorted((a, b) => a - b)).toEqual([101, 202]);
  process.env.DOUBLETAKE_IGNORE_BACKGROUND = '1';
  expect([...(await snapshot(() => false)).procs.keys()]).toEqual([202]);
});
