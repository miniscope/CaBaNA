// Optional time bins before auROC. Deconvolved events are mostly exact zeros, and tied zeros cannot be
// ranked, so frame-wise auROC is pulled toward 0.5 however strongly a cell responds (a cell at 5x its
// rate can score 0.58 on frames and 0.88 on 1 s bins). Binning sums the events per bin first, as the
// framework's `rebin_time` step does (`Session.rebin`, activity summed for event-like data).

import { roundHalfEven } from './decode-shared.ts';

/** Bin lengths the suggestion chooses from, shortest first (seconds). */
export const BIN_CANDIDATES_S = [0.1, 0.25, 0.5, 1, 2, 5];
/** Suggest the shortest bin in which a typical cell is exactly zero in at most this share of bins. */
export const TARGET_ZERO_FRACTION = 0.25;
/**
 * A bin is at most this share of the shortest typical bout of the compared behaviors, so most of a
 * bout's bins lie wholly inside it (on simulated 1.5 s bouts, bins of 2/3 of a bout let activity
 * just before and after the bout count for it; a third did not).
 */
export const MAX_BOUT_SHARE = 1 / 3;
/**
 * A bin counts as in a behavior (or as included) only when all of its frames are, so a kept bin never
 * sums events from frames that frame selection left out (CaLab's rule too).
 */
export const BIN_MIN_FRACTION = 1;

export interface BinInput {
  /** cell * frames + frame */
  neural: ArrayLike<number>;
  cells: number;
  frames: number;
  fs: number;
  /** behavior * frames + frame, 1 = in the behavior; rows may overlap. */
  behaviors: Uint8Array;
  nBehaviors: number;
  mask: Uint8Array;
  /** behavior * frames + frame, 1 = usable for that behavior (see `AurocInput.behaviorMask`). */
  behaviorMask?: Uint8Array;
  speed?: Float64Array;
}

export const framesPerBin = (binS: number, fs: number) => Math.max(1, roundHalfEven(binS * fs));

/**
 * `Session.rebin(bin_s, "sum", 1, drop_mixed=[...], mixed="state")`: events summed per bin; each
 * behavior row, and the shared mask, on when every frame of the bin is; speed averaged over its
 * finite values. The shared mask keeps bins that are partly in a compared behavior. Instead, each
 * behavior in `mixedRows` gets a per-behavior mask (`behaviorMask`, one row per behavior) that is 0
 * in the bins where it covers some but not all frames, and a bin counts in a behavior's mask only
 * when the incoming `behaviorMask` (if any) is 1 on every frame of it. A bin that straddles one
 * behavior's edge therefore still counts for the others. `mixed[r]` is the number of bins dropped
 * from row r by the straddling rule (0 for rows not in `mixedRows`). Frames that do not fill a last
 * bin are dropped. Without `mixedRows` and an incoming `behaviorMask` there is no `behaviorMask`.
 */
export function rebinAuroc<T extends BinInput>(
  m: T,
  binS: number,
  mixedRows: number[] = [],
): T & { k: number; mixed: number[] } {
  const k = framesPerBin(binS, m.fs);
  const n = Math.floor(m.frames / k);
  if (n < 2) throw new Error('The time bin is too long: fewer than two bins would remain.');
  const neural = new Float32Array(m.cells * n);
  for (let c = 0; c < m.cells; c++)
    for (let b = 0; b < n; b++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += m.neural[c * m.frames + b * k + j];
      neural[c * n + b] = s;
    }
  const share = (row: Uint8Array, offset: number, b: number) => {
    let on = 0;
    for (let j = 0; j < k; j++) on += row[offset + b * k + j] ? 1 : 0;
    return on / k >= BIN_MIN_FRACTION ? 1 : 0;
  };
  const behaviors = new Uint8Array(m.nBehaviors * n);
  for (let r = 0; r < m.nBehaviors; r++)
    for (let b = 0; b < n; b++) behaviors[r * n + b] = share(m.behaviors, r * m.frames, b);
  const isMixed = (r: number, b: number) => {
    let on = 0;
    for (let j = 0; j < k; j++) on += m.behaviors[r * m.frames + b * k + j] ? 1 : 0;
    return on > 0 && on < k;
  };
  const mixed = new Array<number>(m.nBehaviors).fill(0);
  let behaviorMask: Uint8Array | undefined;
  if (m.behaviorMask || mixedRows.length) {
    behaviorMask = new Uint8Array(m.nBehaviors * n).fill(1);
    for (let r = 0; r < m.nBehaviors; r++)
      for (let b = 0; b < n; b++) {
        let keep = m.behaviorMask ? share(m.behaviorMask, r * m.frames, b) : 1;
        if (mixedRows.includes(r) && isMixed(r, b)) {
          mixed[r]++;
          keep = 0;
        }
        behaviorMask[r * n + b] = keep;
      }
  }
  const mask = Uint8Array.from({ length: n }, (_, b) => share(m.mask, 0, b));
  let speed: Float64Array | undefined;
  if (m.speed) {
    speed = new Float64Array(n);
    for (let b = 0; b < n; b++) {
      let s = 0;
      let c = 0;
      for (let j = 0; j < k; j++) {
        const v = m.speed[b * k + j];
        if (Number.isFinite(v)) {
          s += v;
          c++;
        }
      }
      speed[b] = c ? s / c : NaN;
    }
  }
  return { ...m, neural, behaviors, mask, behaviorMask, speed, frames: n, fs: m.fs / k, k, mixed };
}

/**
 * Per-behavior guard masks, behavior * frames + frame (1 = kept): the framework's `state_masks`
 * guard. With g = round(guardS * fs), frame t is left out of behavior b's mask when, within
 * [t - g, t + g] (clipped to the recording), there is both a frame in b and a frame not in b, so
 * frames near b's own onsets and offsets go, on both sides, and other behaviors' edges cost b
 * nothing. Smoothing spreads a response about 2 sigma across an edge, so `guardS` is 2 sigma.
 * All ones when g is 0.
 */
export function guardMasks(
  behaviors: Uint8Array,
  nBehaviors: number,
  frames: number,
  fs: number,
  guardS: number,
): Uint8Array {
  const out = new Uint8Array(nBehaviors * frames).fill(1);
  const g = roundHalfEven(guardS * fs);
  if (g <= 0) return out;
  // prefix[i] = frames in the behavior among the first i, so a window count is a difference
  const prefix = new Int32Array(frames + 1);
  for (let r = 0; r < nBehaviors; r++) {
    for (let t = 0; t < frames; t++)
      prefix[t + 1] = prefix[t] + (behaviors[r * frames + t] ? 1 : 0);
    for (let t = 0; t < frames; t++) {
      const lo = Math.max(0, t - g);
      const hi = Math.min(frames, t + g + 1);
      const on = prefix[hi] - prefix[lo];
      if (on > 0 && on < hi - lo) out[r * frames + t] = 0;
    }
  }
  return out;
}

/** Median length (frames) of the runs of included frames inside behavior row `r`; 0 without any. */
export function medianBoutFrames(m: BinInput, r: number): number {
  const runs: number[] = [];
  let run = 0;
  for (let t = 0; t <= m.frames; t++) {
    const on = t < m.frames && m.behaviors[r * m.frames + t] && m.mask[t];
    if (on) run++;
    else if (run) {
      runs.push(run);
      run = 0;
    }
  }
  if (!runs.length) return 0;
  runs.sort((a, b) => a - b);
  const h = runs.length >> 1;
  return runs.length % 2 ? runs[h] : (runs[h - 1] + runs[h]) / 2;
}

/**
 * Median, over cells with any activity, of the share of included bins (of `k` frames) whose summed
 * events are exactly zero. Ties at zero are what compress frame-wise auROC.
 */
export function zeroFraction(m: BinInput, k: number): number {
  const n = Math.floor(m.frames / k);
  const kept: number[] = [];
  for (let b = 0; b < n; b++) {
    let on = 0;
    for (let j = 0; j < k; j++) on += m.mask[b * k + j];
    if (on / k >= BIN_MIN_FRACTION) kept.push(b);
  }
  const shares: number[] = [];
  for (let c = 0; c < m.cells; c++) {
    let zeros = 0;
    let active = false;
    for (const b of kept) {
      let s = 0;
      for (let j = 0; j < k; j++) s += m.neural[c * m.frames + b * k + j];
      if (s === 0) zeros++;
      else active = true;
    }
    if (active && kept.length) shares.push(zeros / kept.length);
  }
  if (!shares.length) return 0;
  shares.sort((a, b) => a - b);
  const h = shares.length >> 1;
  return shares.length % 2 ? shares[h] : (shares[h - 1] + shares[h]) / 2;
}

export interface BinSuggestion {
  /** Suggested bin in seconds; 0 = keep frames (no binning). */
  binS: number;
  /** Zero share at the frame level and in the suggested bins. */
  frameZeros: number;
  binZeros: number;
  /** Longest bin the compared behaviors allow (seconds); Infinity without a behavior. */
  maxS: number;
  /** dense: frames already have few zeros; target: zeros at or below the target; limit: the bout limit stopped it. */
  reason: 'dense' | 'target' | 'limit';
}

/**
 * The shortest bin from `BIN_CANDIDATES_S` in which a typical cell is exactly zero in at most
 * `TARGET_ZERO_FRACTION` of bins, no longer than `MAX_BOUT_SHARE` of the shortest median bout among
 * behavior rows `rows`. Data that already meet the target per frame (traces) are not binned.
 */
export function suggestAurocBin(m: BinInput, rows: number[]): BinSuggestion {
  const frameZeros = zeroFraction(m, 1);
  const bouts = rows.map((r) => medianBoutFrames(m, r)).filter((b) => b > 0);
  const maxS = bouts.length ? (MAX_BOUT_SHARE * Math.min(...bouts)) / m.fs : Infinity;
  if (frameZeros <= TARGET_ZERO_FRACTION)
    return { binS: 0, frameZeros, binZeros: frameZeros, maxS, reason: 'dense' };
  let best: BinSuggestion = { binS: 0, frameZeros, binZeros: frameZeros, maxS, reason: 'limit' };
  for (const binS of BIN_CANDIDATES_S) {
    const k = framesPerBin(binS, m.fs);
    if (k < 2 || binS > maxS + 1e-9 || Math.floor(m.frames / k) < 2) {
      if (binS > maxS + 1e-9) break;
      continue;
    }
    const z = zeroFraction(m, k);
    best = { binS, frameZeros, binZeros: z, maxS, reason: 'limit' };
    if (z <= TARGET_ZERO_FRACTION) return { ...best, reason: 'target' };
  }
  return best;
}

/** One line on what the suggestion is based on. */
export function suggestionText(s: BinSuggestion): string {
  const pct = (x: number) => `${Math.round(100 * x)}%`;
  if (s.reason === 'dense')
    return `A typical cell is zero in ${pct(s.frameZeros)} of frames, so frames are kept as they are.`;
  if (!s.binS)
    return `A typical cell is zero in ${pct(s.frameZeros)} of frames, but the shortest behavior bouts are too short to bin.`;
  const base = `A typical cell is zero in ${pct(s.frameZeros)} of frames and ${pct(s.binZeros)} of ${s.binS} s bins`;
  return s.reason === 'target'
    ? `${base}.`
    : `${base}; longer bins would exceed a third of the shortest typical bout (${+s.maxS.toFixed(2)} s).`;
}
