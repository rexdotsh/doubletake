// Hitches as Apple defines them: a frame shown later than its deadline is late by whole display intervals, and
// the hitch time ratio is the time frames were late per second.

export type Hitches = {
  /** Display intervals that frames were late by, summed. */
  dropped: number;
  /** Time frames were shown late, ms. */
  ms: number;
  /** The longest single hitch, ms. */
  worst: number;
};

export const HITCH_METRICS = ['frames.hitch.ratio', 'frames.dropped', 'frames.hitch.worst'];

export const noHitches = (): Hitches => ({ dropped: 0, ms: 0, worst: 0 });

function addHitch(h: Hitches, missed: number, ms: number): void {
  h.dropped += missed;
  h.ms += ms;
  h.worst = Math.max(h.worst, ms);
}

/** A frame due at `t` (ms) shown `late` ms later, `missed` display intervals; `unverified`: its present is unknown. */
export type Late = { t: number; missed: number; late: number; unverified?: true };

/** The hitches inside [from, to]: one straddling an edge counts only its part inside. */
export function hitchesIn(lates: readonly Late[], from: number, to: number): Hitches {
  const h = noHitches();
  for (const l of lates) {
    const inside = Math.min(to, l.t + l.late) - Math.max(from, l.t);
    if (l.late > 0 && inside > 0) addHitch(h, Math.round((l.missed * inside) / l.late), inside);
  }
  return h;
}

/** The hitch metrics of a window `windowMs` long. */
export function hitchValues(h: Hitches, windowMs: number): Record<string, number> {
  return { 'frames.hitch.ratio': h.ms / (windowMs / 1000), 'frames.dropped': h.dropped, 'frames.hitch.worst': h.worst };
}
