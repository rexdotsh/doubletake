import type { TimedSample } from './profile/native.ts';
import { bytes, int, ns, text } from './proto.ts';

// simpleperf's samples as Perfetto CPU-profile packets: a process tree naming the app's threads, then one packet
// sequence whose first packet interns every function, file, frame and call stack, and a PerfSample per sample on
// the device's wall clock (simpleperf records with --clockid realtime), the clock doubletake's own tracks use.

const REALTIME = 1;
const SEQ_INCREMENTAL_STATE_CLEARED = 1;
const SEQ_NEEDS_INCREMENTAL_STATE = 2;

/** Interns values to ids from 1, in first-seen order. */
function interner<K>() {
  const ids = new Map<K, number>();
  return {
    id(key: K): number {
      const known = ids.get(key);
      if (known) return known;
      ids.set(key, ids.size + 1);
      return ids.size;
    },
    entries: () => [...ids],
  };
}

/** The packets of one profiled run's samples of process `pid` (`app` its name), on packet sequence `sequence`. */
export function perfPackets(samples: readonly TimedSample[], pid: number, app: string, sequence: number): number[] {
  const names = interner<string>();
  const paths = interner<string>();
  const mappings = interner<number>();
  const frames = interner<string>();
  const frameOf = new Map<number, { name: number; mapping: number; pc: number }>();
  const stacks = interner<string>();
  const stackFrames = new Map<number, number[]>();
  const threads = new Map<number, string>();
  const sampled = samples.map((s) => {
    threads.set(s.tid, s.thread);
    // Perfetto's call stacks run from the root to the leaf; simpleperf's from the leaf.
    const ids = s.frames.toReversed().map((f) => {
      const path = paths.id(f.file);
      const mapping = mappings.id(path);
      // The address keeps unresolved and same-named functions apart; Perfetto needs it with a mapping.
      const id = frames.id(`${f.name}\u0000${f.file}\u0000${f.pc}`);
      frameOf.set(id, { name: names.id(f.name), mapping, pc: f.pc });
      return id;
    });
    const stack = stacks.id(ids.join(','));
    stackFrames.set(stack, ids);
    return { s, stack };
  });
  const packet = (body: number[]) => bytes(1, [...int(10, sequence), ...body]);
  const tree = bytes(2, [
    ...bytes(1, [...int(1, pid), ...text(3, app)]),
    ...[...threads].flatMap(([tid, name]) => bytes(2, [...int(1, tid), ...text(2, name), ...int(3, pid)])),
  ]);
  const interned = bytes(12, [
    ...names.entries().flatMap(([s, id]) => bytes(5, [...int(1, id), ...text(2, s)])),
    ...paths.entries().flatMap(([s, id]) => bytes(17, [...int(1, id), ...text(2, s)])),
    ...mappings.entries().flatMap(([path, id]) => bytes(19, [...int(1, id), ...int(7, path)])),
    ...frames.entries().flatMap(([, id]) => {
      const f = frameOf.get(id);
      return f ? bytes(6, [...int(1, id), ...int(2, f.name), ...int(3, f.mapping), ...int(4, f.pc)]) : [];
    }),
    ...stacks
      .entries()
      .flatMap(([, id]) => bytes(7, [...int(1, id), ...(stackFrames.get(id) ?? []).flatMap((f) => int(2, f))])),
  ]);
  const first = samples[0];
  return [
    ...packet([...int(13, SEQ_INCREMENTAL_STATE_CLEARED), ...interned]),
    ...packet([...(first ? [...int(8, ns(first.ms)), ...int(58, REALTIME)] : []), ...tree]),
    ...sampled.flatMap(({ s, stack }) =>
      packet([
        ...int(8, ns(s.ms)),
        ...int(58, REALTIME),
        ...int(13, SEQ_NEEDS_INCREMENTAL_STATE),
        ...bytes(66, [...int(2, pid), ...int(3, s.tid), ...int(4, stack)]),
      ]),
    ),
  ];
}
