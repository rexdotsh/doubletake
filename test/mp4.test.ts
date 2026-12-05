import { expect, test } from 'bun:test';
import { frameClock } from '../src/mp4.ts';

const box = (type: string, ...body: Buffer[]) => {
  const content = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + content.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, content]);
};
const u32 = (...values: number[]) => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v, 4 * i));
  return b;
};
const u64 = (value: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(value));
  return b;
};

/** Winscope v2: realtime − elapsed = 1.7e18 ns, frames at elapsed 5.00025 s and 5.016 s. */
function winscope({ count = 2, frames = [5_000_250_000n, 5_016_000_000n] } = {}) {
  const b = Buffer.alloc(32 + 8 * frames.length);
  b.write('#VV1NSC0PET1ME2#', 0, 'latin1');
  b.writeUInt32LE(2, 16);
  b.writeBigInt64LE(1_700_000_000_000_000_000n, 20);
  b.writeUInt32LE(count, 28);
  frames.forEach((f, i) => b.writeBigUInt64LE(f, 32 + 8 * i));
  return b;
}

type Layout = { handler?: string; entry?: string; samples?: number; into?: 'mdat' | 'free' };

/**
 * An MP4 laid out as screenrecord's muxer writes it (checked against a real one): ftyp, moov with a video track
 * and the metadata track (handler `meta`, entry `mett`, one sample, sizes per sample, co64), free, then mdat.
 */
function mp4(sample: Buffer, { handler = 'meta', entry = 'mett', samples = 1, into = 'mdat' }: Layout = {}) {
  const ftyp = box('ftyp', Buffer.from('mp42\0\0\0\0', 'latin1'));
  const video = Buffer.alloc(64, 7);
  const track = (kind: string, fourcc: string, count: number, size: number, at: number) =>
    box(
      'trak',
      box(
        'mdia',
        box('hdlr', u32(0, 0), Buffer.from(kind, 'latin1'), Buffer.alloc(12)),
        box(
          'minf',
          box(
            'stbl',
            box('stsd', u32(0, 1, 16), Buffer.from(fourcc, 'latin1'), Buffer.alloc(8)),
            box('stsz', u32(0, 0, count, size)),
            box('co64', u32(0, 1), u64(at)),
          ),
        ),
      ),
    );
  // The moov's size does not depend on the offsets, so lay it out once to find where the data starts.
  const moovOf = (videoAt: number, sampleAt: number) =>
    box(
      'moov',
      track('vide', 'avc1', 1, video.length, videoAt),
      track(handler, entry, samples, sample.length, sampleAt),
    );
  const head = ftyp.length + moovOf(0, 0).length;
  const free = box('free', into === 'free' ? sample : Buffer.alloc(8));
  const dataAt = head + free.length + 8;
  const sampleAt = into === 'free' ? head + 8 : dataAt + video.length;
  const mdat = box('mdat', video, into === 'free' ? Buffer.alloc(0) : sample);
  return Buffer.concat([ftyp, moovOf(dataAt, sampleAt), free, mdat]);
}

test("screenrecord's frame clock: the first frame on the device wall clock, and wall minus boot clock", () => {
  expect(frameClock(mp4(winscope()))).toEqual({ first: 1_700_000_005_000.25, realMinusBoot: 1_700_000_000_000 });
});

test('no clock from anything but a one-sample metadata track inside mdat, filled exactly by its count', () => {
  expect(frameClock(mp4(winscope(), { handler: 'vide' }))).toBeUndefined();
  expect(frameClock(mp4(winscope(), { entry: 'avc1' }))).toBeUndefined();
  expect(frameClock(mp4(winscope(), { samples: 0 }))).toBeUndefined();
  expect(frameClock(mp4(winscope(), { into: 'free' }))).toBeUndefined();
  expect(frameClock(mp4(winscope({ count: 3 })))).toBeUndefined();
  expect(frameClock(mp4(winscope({ frames: [5_016_000_000n, 5_000_000_000n] })))).toBeUndefined();
  const file = mp4(winscope());
  expect(frameClock(file.subarray(0, file.length - 10))).toBeUndefined();
  // The bytes are in the file, but no sample table points at them.
  expect(frameClock(Buffer.concat([box('ftyp', Buffer.alloc(8)), box('mdat', winscope())]))).toBeUndefined();
});
