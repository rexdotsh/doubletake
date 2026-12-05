// The few protobuf pieces Perfetto traces need, written and read by hand (no dependencies).

// BigInt: nanoseconds since the epoch pass 2^53.
const varint = (n: number | bigint): number[] => {
  const out: number[] = [];
  let v = typeof n === 'bigint' ? n : BigInt(Math.max(0, Math.round(n)));
  while (v >= 128n) {
    out.push(Number(v % 128n) | 128);
    v /= 128n;
  }
  out.push(Number(v));
  return out;
};
/** Ms to ns, exact to the microsecond. */
export const ns = (ms: number) => BigInt(Math.round(ms * 1000)) * 1000n;
export const int = (field: number, v: number | bigint) => [...varint(field * 8), ...varint(v)];
export const bytes = (field: number, body: readonly number[]) => [
  ...varint(field * 8 + 2),
  ...varint(body.length),
  ...body,
];
export const text = (field: number, s: string) => bytes(field, [...Buffer.from(s)]);
export const double = (field: number, v: number) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return [...varint(field * 8 + 1), ...b];
};

/** Each field of a message: number, wire type, where it starts and ends, where its body starts, a varint's value. */
export function* raw(
  buf: Uint8Array,
): Generator<{ n: number; wire: number; start: number; body: number; end: number; value: number }> {
  let at = 0;
  const read = () => {
    let v = 0;
    let scale = 1;
    for (;;) {
      if (at >= buf.length) throw new Error('a Perfetto trace ends inside a varint: the file is cut short');
      const b = buf[at++] ?? 0;
      v += (b & 0x7f) * scale;
      scale *= 128;
      if (b < 0x80) return v;
    }
  };
  while (at < buf.length) {
    const start = at;
    const key = read();
    const wire = key & 7;
    const n = Math.floor(key / 8);
    let value = 0;
    let body = at;
    if (wire === 0) value = read();
    else if (wire === 2) {
      const length = read();
      body = at;
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new Error(`a Perfetto trace has wire type ${wire}`);
    if (at > buf.length) throw new Error('a Perfetto trace field runs past its end: the file is cut short');
    yield { n, wire, start, body, end: at, value };
  }
}
