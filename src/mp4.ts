// screenrecord (Android 14+) writes Winscope's frame times into its MP4 as the one sample of a metadata track
// (handler `meta`, sample entry `mett`): `#VV1NSC0PET1ME2#`, version 2 (u32), realtime minus elapsed-realtime
// (i64 ns), a frame count (u32), then each frame's elapsed-realtime (u64 ns), all little endian
// (frameworks/av/cmds/screenrecord/screenrecord.cpp). Elapsed-realtime is the device's boot clock.

const MAGIC = Buffer.from('#VV1NSC0PET1ME2#');
const HEADER = MAGIC.length + 4 + 8 + 4;

type Box = { type: string; start: number; end: number };

/** The boxes inside `[from, to)`; a box whose size runs past its parent ends the list, as a truncated file does. */
function boxes(b: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  for (let at = from; at + 8 <= to;) {
    let size = b.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = Number(b.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) break;
    out.push({ type: b.toString('latin1', at + 4, at + 8), start: at + header, end: at + size });
    at += size;
  }
  return out;
}

const child = (b: Buffer, box: Box | undefined, type: string) =>
  box ? boxes(b, box.start, box.end).find((c) => c.type === type) : undefined;

/** The single sample of each metadata track (`meta` handler, `mett` entry) that lies wholly inside an `mdat`. */
function metadataSamples(b: Buffer): Buffer[] {
  const top = boxes(b, 0, b.length);
  const mdats = top.filter((x) => x.type === 'mdat');
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) return [];
  return boxes(b, moov.start, moov.end)
    .filter((x) => x.type === 'trak')
    .flatMap((trak) => {
      const mdia = child(b, trak, 'mdia');
      const hdlr = child(b, mdia, 'hdlr');
      const stbl = child(b, child(b, mdia, 'minf'), 'stbl');
      const stsd = child(b, stbl, 'stsd');
      const stsz = child(b, stbl, 'stsz');
      const chunks = child(b, stbl, 'co64') ?? child(b, stbl, 'stco');
      if (!hdlr || !stsd || !stsz || !chunks || hdlr.end - hdlr.start < 12 || stsd.end - stsd.start < 16) return [];
      if (b.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'meta') return [];
      if (b.toString('latin1', stsd.start + 12, stsd.start + 16) !== 'mett') return [];
      // stsz: version and flags, a fixed size (0: one size per sample follows), the sample count.
      if (stsz.end - stsz.start < 12 || b.readUInt32BE(stsz.start + 8) !== 1) return [];
      const fixed = b.readUInt32BE(stsz.start + 4);
      if (!fixed && stsz.end - stsz.start < 16) return [];
      const size = fixed || b.readUInt32BE(stsz.start + 12);
      const wide = chunks.type === 'co64';
      if (chunks.end - chunks.start < (wide ? 16 : 12) || b.readUInt32BE(chunks.start + 4) !== 1) return [];
      const offset = wide ? Number(b.readBigUInt64BE(chunks.start + 8)) : b.readUInt32BE(chunks.start + 8);
      const inMdat = mdats.some((m) => offset >= m.start && offset + size <= m.end);
      return inMdat ? [b.subarray(offset, offset + size)] : [];
    });
}

/**
 * The device clock of an MP4 from screenrecord: its first video frame on the device's wall clock (ms), and the
 * device's wall clock minus its boot clock (ms). Only from a metadata sample whose declared frame count fills it
 * exactly and whose frame times never go back; undefined for any other file.
 */
export function frameClock(mp4: Buffer): { first: number; realMinusBoot: number } | undefined {
  for (const s of metadataSamples(mp4)) {
    if (s.length < HEADER || !s.subarray(0, MAGIC.length).equals(MAGIC)) continue;
    if (s.readUInt32LE(MAGIC.length) !== 2) continue;
    const count = s.readUInt32LE(MAGIC.length + 12);
    if (count === 0 || s.length !== HEADER + 8 * count) continue;
    const times = Array.from({ length: count }, (_, i) => s.readBigUInt64LE(HEADER + 8 * i));
    if (times.some((t, i) => i > 0 && t < (times[i - 1] ?? 0n))) continue;
    const realMinusBoot = s.readBigInt64LE(MAGIC.length + 4);
    return {
      first: Number(((times[0] ?? 0n) + realMinusBoot) / 1000n) / 1000,
      realMinusBoot: Number(realMinusBoot / 1000n) / 1000,
    };
  }
  return undefined;
}
