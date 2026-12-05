import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sideBySide } from '../src/video.ts';

const dirs: string[] = [];
const ffmpegBefore = process.env.DOUBLETAKE_FFMPEG;
afterEach(() => {
  if (ffmpegBefore === undefined) delete process.env.DOUBLETAKE_FFMPEG;
  else process.env.DOUBLETAKE_FFMPEG = ffmpegBefore;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An ffmpeg that lists VideoToolbox but refuses to encode with it, as Intel macOS builds do with -q:v. */
function fakeFfmpeg(): { dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dt-video-'));
  dirs.push(dir);
  const log = join(dir, 'calls');
  const bin = join(dir, 'ffmpeg');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  *-encoders*) echo ' V....D h264_videotoolbox VideoToolbox H.264 Encoder' ;;
  *h264_videotoolbox*) echo 'Error: -q:v is not supported on this platform' >&2; exit 1 ;;
  *libx264*) for last; do :; done; : > "$last" ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  process.env.DOUBLETAKE_FFMPEG = bin;
  return { dir, log };
}

test('side-by-side falls back to libx264 when VideoToolbox is listed but refuses the encode', async () => {
  const { dir, log } = fakeFfmpeg();
  const clip = (label: string) => ({ file: join(dir, `${label}.mp4`), label, start: 0, seconds: 2 });
  await sideBySide(clip('base'), clip('head'), join(dir, 'out.mp4'));
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  expect(calls.filter((c) => c.includes('h264_videotoolbox')).length).toBe(1);
  expect(calls.at(-1)).toContain('libx264');
});
