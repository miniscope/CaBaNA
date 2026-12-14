import { describe, expect, it } from 'vitest';
import { analyzeAuroc, tiedPairs, type AurocInput } from '../lib/auroc.ts';
import { guardMasks, rebinAuroc, type BinInput } from '../lib/auroc-bin.ts';
import { aurocPlan, type AurocData } from '../lib/auroc-run.ts';
import ref from './auroc_bin_reference.json';

// auroc_bin_reference.json holds what the Python framework returned for these inputs with
// per-behavior comparison masks (made by make_auroc_bin_reference.py): time bins that leave a bin out
// for the one behavior it straddles, the guard around a behavior's own edges, both together, and
// behavior A against B. The browser engine must build the same masks and give the same auROC and
// p-values from the same shifts.

type Case = {
  shifts: number[];
  observed: (number | null)[];
  p: (number | null)[];
  tied: (number | null)[];
};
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
const withGuard = (m: typeof frames, guardS: number) => ({
  ...m,
  behaviorMask: guardMasks(m.behaviors, m.nBehaviors, m.frames, m.fs, guardS),
});
const both = [0, 1];

/** The auROC and p-values of `input` from the framework's shifts, against the framework's. */
function sameAuroc(input: AurocInput, c: Case) {
  const r = analyzeAuroc(input, c.shifts, 'none');
  same(r.observed, c.observed, 6);
  same(r.pRaw, c.p, 12);
  same(r.tiedPairs!, c.tied, 12);
  same(tiedPairs(input), c.tied, 12);
}

describe('auROC time bins match the framework engine', () => {
  const c = ref.cases.binned;
  const binned = rebinAuroc(frames, ref.bin_s, both);
  it('bins of the same length', () => {
    expect(binned.frames).toBe(c.frames);
    expect(binned.fs).toBeCloseTo(c.fs, 12);
  });
  it('events summed per bin', () => same(binned.neural, c.neural, 4)); // Float32 sums
  it('behaviors only in bins they fill', () =>
    expect(Array.from(binned.behaviors)).toEqual(c.onehot.flat()));
  it('the shared mask keeps straddling bins; each behavior leaves out its own', () => {
    expect(c.support_none).toBe(true);
    expect(Array.from(binned.mask)).toEqual(c.mask);
    expect(Array.from(binned.behaviorMask!)).toEqual(c.behavior_mask.flat());
    expect(binned.mixed).toEqual(c.mixed_dropped);
  });
  it('speed averaged over its finite values', () => same(binned.speed!, c.speed, 12));
  it('the same auROC and p-values from the same shifts', () => sameAuroc(binned, c));
});

describe('the guard around a behavior’s own edges matches the framework', () => {
  const c = ref.cases.guard;
  const m = withGuard(frames, c.guard_s);
  it('the same per-behavior masks on frames', () =>
    expect(Array.from(m.behaviorMask)).toEqual(c.behavior_mask.flat()));
  it('the same auROC and p-values from the same shifts', () => sameAuroc(m, c));
  it('guard, then bins: the bin is kept only when every frame is', () => {
    const g = ref.cases.guard_binned;
    const binned = rebinAuroc(m, ref.bin_s, both);
    expect(Array.from(binned.behaviorMask!)).toEqual(g.behavior_mask.flat());
    expect(binned.mixed).toEqual(g.mixed_dropped);
    sameAuroc(binned, g);
  });
});

describe('behavior A against B matches the framework', () => {
  const c = ref.cases.pair;
  const data: AurocData = {
    ...frames,
    neural: Float32Array.from(nan(ref.neural)),
    cellIds: Array.from({ length: ref.cells }, (_, i) => i),
    labels: ['A', 'B'],
    excluded: { missingSpeed: 0, slow: 0 },
    info: ['A', 'B'].map((label) => ({ label, duration: 1, bouts: 1, during: 1, outside: 1 })),
    cellsMissing: [],
  };
  const pairSettings = {
    compare: 'behavior' as const,
    pairA: 'A',
    pairB: 'B',
    unselected: [],
    binMode: 'manual' as const,
    binS: ref.bin_s,
  };
  const plan = aurocPlan(data, { ...pairSettings, guardS: c.guard_s });
  it('the same comparison mask for A', () => {
    expect(Array.from(plan.input.behaviorMask!)).toEqual(c.behavior_mask[0]);
    expect(Array.from(plan.input.mask)).toEqual(c.mask);
  });
  it('the same auROC and p-values from the same shifts', () => sameAuroc(plan.input, c));
  it('without smoothing, the bins kept are those of the earlier rule (A xor B, no bin partly in either)', () => {
    const noGuard = aurocPlan(data, { ...pairSettings, guardS: 0 });
    const k = Math.round(ref.bin_s * ref.fs);
    const [ra, rb] = [0, 1].map((r) =>
      frames.behaviors.subarray(r * ref.frames, (r + 1) * ref.frames),
    );
    const kept = Array.from({ length: Math.floor(ref.frames / k) }, (_, b) => {
      const bin = (row: Uint8Array) => Array.from(row.subarray(b * k, (b + 1) * k));
      const whole = (x: number[]) => x.every((v) => v === 1);
      const partly = (x: number[]) => x.some((v) => v === 1) && !whole(x);
      const [a, bb] = [bin(ra), bin(rb)];
      const inMask = whole(bin(frames.mask));
      return inMask && !partly(a) && !partly(bb) && whole(a) !== whole(bb) ? 1 : 0;
    });
    const used = Array.from(noGuard.input.mask, (m, b) => m & noGuard.input.behaviorMask![b]);
    expect(used).toEqual(kept);
  });
});
