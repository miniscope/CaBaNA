// What the auROC results screen exports: one CSV of the cell-behavior pairs, and the run's settings as JSON.

import { MIN_GROUP_S, minGroupSamples } from './auroc.ts';
import type { AurocOutcome } from './auroc-run.ts';
import {
  aurocOf,
  guardText,
  pAdjOf,
  pRawOf,
  referenceText,
  responseAt,
  RESPONSE_CSV,
  summarize,
  TIED_PAIRS_NOTE,
  tiedOf,
} from './auroc-view.ts';

const CORRECTION_TEXT = {
  max_stat:
    'max-stat (Westfall-Young single-step minimum p) across the selected behaviors within each cell; not corrected across cells',
  none: 'none',
};

/** One row per cell and behavior. The `#` lines state the correction and its scope, which the p-values depend on. */
export function aurocCsv(out: AurocOutcome): string {
  const s = out.settings;
  const head = [
    `# correction: ${CORRECTION_TEXT[s.correction]}; alpha=${s.alpha}; two-sided`,
    `# behaviors in the family: ${out.labels.join(', ')}`,
    `# reference: ${referenceText(out)}`,
    ...(guardText(out.prep.eventSigmaS) ? [`# Guard: ${guardText(out.prep.eventSigmaS)}`] : []),
    `# frames excluded below a minimum speed: ${s.speedFilter ? `${s.minSpeed} cm/s (behavior and reference frames; frames with missing speed are also excluded)` : 'no speed filter'}`,
    `# shuffles=${s.nShuffles}; minimum_shift_s=${out.minShiftS}; seed=${s.seed}; method=${s.method === 'speed' ? 'speed-matched circular shift' : 'circular shift'}`,
    `# time bin: ${s.binMode !== 'off' && s.binS > 0 ? `${s.binS} s (${s.binMode === 'auto' ? 'suggested from the data' : 'set by hand'}); events summed per bin, bins partly in a behavior left out of that behavior's comparison` : 'none (every frame)'}`,
    '# cell is numbered from 1; cell_index is the 0-based row in the neural data file',
    `# tied_pairs: ${TIED_PAIRS_NOTE}`,
    'cell,cell_index,behavior,auroc,p_unadjusted,p_adjusted,response,tied_pairs',
  ];
  const v = (x: number) => (Number.isNaN(x) ? '' : x);
  const rows: string[] = [];
  out.cellIds.forEach((id, c) =>
    out.labels.forEach((label, b) =>
      rows.push(
        [
          id + 1,
          id,
          JSON.stringify(label),
          v(aurocOf(out, c, b)),
          v(pRawOf(out, c, b)),
          v(pAdjOf(out, c, b)),
          RESPONSE_CSV[responseAt(out, c, b)],
          v(tiedOf(out, c, b) ?? NaN),
        ].join(','),
      ),
    ),
  );
  return [...head, ...rows].join('\n');
}

/** Everything the run used and chose, for reproducing it. */
export function aurocMetadata(out: AurocOutcome) {
  const s = out.settings;
  const sum = summarize(out);
  const min = minGroupSamples(out.input.fs);
  return {
    analysis: 'auroc',
    cells_analyzed: out.cellIds.length,
    cells_not_evaluated_missing_neural_values: out.cellsMissing.map((c) => out.cellIds[c] + 1),
    frames: {
      included: out.input.mask.reduce((a, b) => a + b, 0),
      total: out.input.frames,
      excluded: out.excluded,
    },
    behaviors: out.info.map((i) => ({
      ...i,
      tested: i.during >= min && i.outside >= min,
    })),
    min_group_s: MIN_GROUP_S,
    time_bin: {
      mode: s.binMode,
      bin_s: s.binMode !== 'off' && s.binS > 0 ? s.binS : null,
      rule: 'events summed per bin; a bin partly in a behavior is left out of that behavior’s comparison only; a bin is included only when all of its frames are',
    },
    guard: guardText(out.prep.eventSigmaS) ?? null,
    frame_selection: {
      speed_filter: s.speedFilter,
      minimum_speed_cm_s: s.speedFilter ? s.minSpeed : undefined,
    },
    comparison: {
      against: out.against ?? 'all_other_frames',
      method: s.method === 'speed' ? 'covariate_matched_shift (speed)' : 'circular_shift',
      minimum_shift_s: out.minShiftS,
      minimum_shift_auto: s.shiftAuto,
      timescale: out.timescale,
      shuffles: s.nShuffles,
      unique_shifts: out.uniqueShifts,
      seed: s.seed,
      shifts: Array.from(out.shifts),
      speed_matching: out.matched
        ? {
            ...s.match,
            candidates: out.matched.candidates,
            acceptance_rate: out.matched.acceptanceRate,
            balance_max: out.matched.balanceMax,
            balance_mean: out.matched.balanceMean,
            reused: out.matched.reused,
          }
        : undefined,
    },
    statistics: {
      alpha: s.alpha,
      tail: 'two',
      correction: s.correction,
      correction_scope:
        s.correction === 'max_stat' ? 'across the selected behaviors within each cell' : 'none',
      response_uses: 'adjusted p-value',
    },
    results: {
      evaluated_cells: sum.evaluated,
      responding_cells: sum.respondingCells,
      significant_pairs: sum.significantPairs,
      excited: sum.excited,
      inhibited: sum.inhibited,
    },
    seconds: out.seconds,
  };
}
