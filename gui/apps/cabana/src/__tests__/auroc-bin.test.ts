import { describe, expect, it } from 'vitest';
import {
  guardMasks,
  medianBoutFrames,
  rebinAuroc,
  suggestAurocBin,
  zeroFraction,
  type BinInput,
} from '../lib/auroc-bin.ts';
import { observedAuroc } from '../lib/auroc.ts';

/** Seeded generator, so the simulated sessions are fixed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/** `cells` cells at `rateHz` events/s, 5x inside 2 s cues every 12 s; dense = add a small value to every frame. */
function session(cells: number, rateHz: number, dense = false): BinInput {
  const fs = 20;
  const frames = 20 * 600;
  const r = rng(1);
  const behaviors = new Uint8Array(frames);
  for (let t = 0; t < frames; t++) behaviors[t] = t % 240 < 40 ? 1 : 0;
  const neural = new Float32Array(cells * frames);
  for (let c = 0; c < cells; c++)
    for (let t = 0; t < frames; t++) {
      const p = (rateHz / fs) * (behaviors[t] ? 5 : 1);
      neural[c * frames + t] = (r() < p ? 1 + r() : 0) + (dense ? 0.01 + r() * 0.01 : 0);
    }
  return {
    neural,
    cells,
    frames,
    fs,
    behaviors,
    nBehaviors: 1,
    mask: new Uint8Array(frames).fill(1),
  };
}

describe('rebinAuroc', () => {
  it('sums events and keeps a behavior, and the mask, only in bins they fill', () => {
    const m: BinInput = {
      neural: Float32Array.from([1, 0, 2, 0, 0, 3, 0]),
      cells: 1,
      frames: 7,
      fs: 10,
      behaviors: Uint8Array.from([1, 1, 1, 0, 0, 0, 1]),
      nBehaviors: 1,
      mask: Uint8Array.from([1, 1, 1, 0, 1, 1, 1]),
      speed: Float64Array.from([1, 3, NaN, 5, 2, 2, 9]),
    };
    const b = rebinAuroc(m, 0.2); // 2 frames per bin, the 7th frame is dropped
    expect(b.k).toBe(2);
    expect(b.frames).toBe(3);
    expect(b.fs).toBe(5);
    expect(Array.from(b.neural)).toEqual([1, 2, 3]);
    expect(Array.from(b.behaviors)).toEqual([1, 0, 0]);
    expect(Array.from(b.mask)).toEqual([1, 0, 1]);
    expect(Array.from(b.speed!)).toEqual([2, 5, 2]);
  });
  it('leaves a bin that is partly in a behavior out of that behavior only', () => {
    const m: BinInput = {
      neural: Float32Array.from([1, 0, 2, 0, 0, 3, 4, 4]),
      cells: 1,
      frames: 8,
      fs: 10,
      // row 0: bin 0 pure in, bin 1 mixed, bin 2 pure out, bin 3 mixed; row 1 mixed only in bin 2
      behaviors: Uint8Array.from([1, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0]),
      nBehaviors: 2,
      mask: new Uint8Array(8).fill(1),
    };
    const one = rebinAuroc(m, 0.2, [0]);
    expect(Array.from(one.mask)).toEqual([1, 1, 1, 1]); // the shared mask keeps every bin
    expect(Array.from(one.behaviorMask!)).toEqual([1, 0, 1, 0, 1, 1, 1, 1]);
    expect(one.mixed).toEqual([2, 0]);
    const both = rebinAuroc(m, 0.2, [0, 1]);
    expect(Array.from(both.behaviorMask!)).toEqual([1, 0, 1, 0, 1, 1, 0, 1]);
    expect(both.mixed).toEqual([2, 1]);
    expect(rebinAuroc(m, 0.2).behaviorMask).toBeUndefined();
  });
  it('keeps only bins whose frames are all in the incoming per-behavior mask', () => {
    const m: BinInput = {
      neural: new Float32Array(6),
      cells: 1,
      frames: 6,
      fs: 10,
      behaviors: new Uint8Array(6),
      nBehaviors: 1,
      mask: new Uint8Array(6).fill(1),
      behaviorMask: Uint8Array.from([1, 1, 1, 0, 1, 1]),
    };
    expect(Array.from(rebinAuroc(m, 0.2).behaviorMask!)).toEqual([1, 0, 1]);
  });
  it('refuses a bin that leaves fewer than two bins', () => {
    expect(() => rebinAuroc(session(1, 1), 1000)).toThrow(/too long/);
  });
});

describe('guardMasks', () => {
  const on = (n: number, ...runs: [number, number][]) => {
    const a = new Uint8Array(n);
    for (const [x, y] of runs) a.fill(1, x, y);
    return a;
  };
  const left = (m: Uint8Array) => Array.from(m, (v, t) => (v ? -1 : t)).filter((t) => t >= 0);
  it("leaves out frames within the guard of a behavior's own edges only", () => {
    const n = 40;
    const rows = Uint8Array.from([...on(n, [10, 20]), ...on(n, [25, 30])]);
    const g = guardMasks(rows, 2, n, 10, 0.2); // 2 frames each side
    expect(left(g.subarray(0, n))).toEqual([8, 9, 10, 11, 18, 19, 20, 21]);
    expect(left(g.subarray(n))).toEqual([23, 24, 25, 26, 28, 29, 30, 31]);
  });
  it('has a zero border: the recording edge is not an offset', () => {
    const g = guardMasks(on(20, [0, 8]), 1, 20, 10, 0.3);
    expect(left(g)).toEqual([5, 6, 7, 8, 9, 10]);
  });
  it('is all ones without a guard', () => {
    expect(guardMasks(on(10, [3, 5]), 1, 10, 10, 0).every((v) => v === 1)).toBe(true);
  });
});

describe('bin suggestion', () => {
  it('measures bouts and zeros', () => {
    const m = session(5, 0.5);
    expect(medianBoutFrames(m, 0)).toBe(40);
    expect(zeroFraction(m, 1)).toBeGreaterThan(0.9);
    expect(zeroFraction(m, 20)).toBeLessThan(zeroFraction(m, 1));
  });
  it('bins sparse events, capped at a third of the shortest bout', () => {
    const s = suggestAurocBin(session(20, 0.5), [0]);
    expect(s.maxS).toBeCloseTo(2 / 3);
    expect(s.binS).toBeGreaterThan(0);
    expect(s.binS).toBeLessThanOrEqual(2 / 3);
  });
  it('keeps frames for dense data', () => {
    const s = suggestAurocBin(session(5, 0.5, true), [0]);
    expect(s).toMatchObject({ binS: 0, reason: 'dense' });
  });
  it('raises the auROC of responding cells', () => {
    const m = session(20, 0.5);
    const asInput = (x: BinInput) => ({ ...x, neural: Float64Array.from(x.neural) });
    const med = (a: Float64Array) => [...a].sort((p, q) => p - q)[a.length >> 1];
    const frames = med(observedAuroc(asInput(m)));
    const bins = med(observedAuroc(asInput(rebinAuroc(m, suggestAurocBin(m, [0]).binS, [0]))));
    expect(bins).toBeGreaterThan(frames + 0.1);
  });
});
