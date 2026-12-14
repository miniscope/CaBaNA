import { describe, expect, it } from 'vitest';
import { analyzeAuroc, type AurocInput } from '../lib/auroc.ts';
import { rebinAuroc, type BinInput } from '../lib/auroc-bin.ts';
import ref from './auroc_bin_reference.json';

// auroc_bin_reference.json holds what the Python framework returned for these inputs, binned the way
// the framework engine runs auROC on time bins (made by make_auroc_bin_reference.py). The browser
// engine must bin them the same way and give the same auROC and p-values from the same shifts.

const nan = (a: (number | null)[]) => a.map((x) => (x === null ? NaN : x));
const same = (got: ArrayLike<number>, want: (number | null)[], digits = 9) => {
  const w = nan(want);
  expect(got.length).toBe(w.length);
  w.forEach((x, i) => {
    if (Number.isNaN(x)) expect(got[i], `index ${i}`).toBeNaN();
    else expect(got[i], `index ${i}`).toBeCloseTo(x, digits);
  });
};

const frames: AurocInput & BinInput = {
  neural: Float64Array.from(nan(ref.neural)),
  cells: ref.cells,
  frames: ref.frames,
  fs: ref.fs,
  behaviors: Uint8Array.from(ref.onehot.flat()),
  nBehaviors: ref.states,
  mask: Uint8Array.from(ref.mask),
  speed: Float64Array.from(nan(ref.speed)),
};
const binned = rebinAuroc(frames, ref.bin_s, [0, 1]);
const b = ref.binned;

describe('auROC time bins match the framework engine', () => {
  it('bins of the same length', () => {
    expect(binned.frames).toBe(b.frames);
    expect(binned.fs).toBeCloseTo(b.fs, 12);
  });
  it('events summed per bin', () => same(binned.neural, b.neural, 4)); // Float32 sums
  it('behaviors only in bins they fill', () =>
    expect(Array.from(binned.behaviors)).toEqual(b.onehot.flat()));
  it('the same bins kept: none straddling a bout edge or an excluded frame', () => {
    expect(Array.from(binned.mask)).toEqual(b.mask);
    expect(binned.mixed).toBe(b.mixed_dropped);
  });
  it('speed averaged over its finite values', () => same(binned.speed!, b.speed, 12));
  it('the same auROC and p-values from the same shifts', () => {
    const r = analyzeAuroc(binned, ref.shifts, 'none');
    same(r.observed, ref.observed, 6);
    same(r.pRaw, ref.p, 12);
  });
});
