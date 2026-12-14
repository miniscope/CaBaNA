// Running the auROC analysis: the data it takes (neural data, behavior frame labels, the frames
// kept by Preprocess), settings, the run on the worker pool, and the results the panel reads.

import { createEffect, createMemo, createRoot, createSignal, on } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import type { WorkerPool } from '@calab/compute';
import type { RunRecord } from './bridge-client.ts';
import { START_COMMAND } from './bridge-status.ts';
import { engineFor, frameworkReady, secondsBetween, type EngineId } from './engine.ts';
import { aurocFromFramework, savedDrawsOfCell, type SavedDraws } from './auroc-results.ts';
import { openedRun } from './results-nav.ts';
import { runSource } from './results-store.ts';
import { active, cancelRun, history, lastError, latest, runAnalysis } from './runs.ts';
import {
  behaviorFrames,
  frameCounts,
  minGroupSamples,
  shiftedAurocCell,
  type AurocInput,
  type AurocMinShift,
  type AurocResult,
} from './auroc.ts';
import { createAurocWorkerPool, type AurocPoolJob } from './auroc-pool.ts';
import { dilateMask } from './framework.ts';
import { placeNeural, positionIssue, positionOnNeural } from './prepared.ts';
import { DEFAULT_PREP, prep } from './preprocess.ts';
import { DEFAULT_MATCH, fillMissing, type MatchedDraw, type MatchOptions } from './speed-match.ts';
import { preselectUnselected } from './labels.ts';
import { annotationResults, frameTimes, onClear, roleOf } from './store.ts';
import { rangeIssue, type Range } from './ranges.ts';
import { runDeps, type Uses } from './run-deps.ts';
import { saveBrowserRun } from './browser-records.ts';
import { aurocCsv, aurocMetadata } from './auroc-export.ts';
import { guardMasks, rebinAuroc, suggestAurocBin } from './auroc-bin.ts';

/** Behaviors to leave out when the panel first opens: those not marked measured (a preselection only). */
export const aurocPreselected = (labels: string[]) =>
  preselectUnselected(labels, roleOf, 'measured');

export interface BehaviorInfo {
  label: string;
  /** Seconds annotated, and the number of bouts. */
  duration: number;
  bouts: number;
  /** Included frames during and outside the behavior. */
  during: number;
  outside: number;
}

/** What the analysis takes, from the loaded files and the Preprocess settings. */
export interface AurocData {
  neural: Float32Array;
  cellIds: number[];
  cells: number;
  frames: number;
  fs: number;
  /** Every annotated behavior, one 0/1 row each, as Preprocess leaves them (bouts widened by the label padding). */
  labels: string[];
  behaviors: Uint8Array;
  /** The Preprocess frame selection: 1 for frames kept. */
  mask: Uint8Array;
  /** `minSpeed` is the auROC speed filter used, or undefined when it is off. Each frame is counted once, under missing speed first. */
  excluded: { missingSpeed: number; slow: number; minSpeed?: number };
  info: BehaviorInfo[];
  /** Cells with a missing neural value among the included frames: Not evaluated. */
  cellsMissing: number[];
  /** Speed on the neural frames, when position is loaded (for speed matching). */
  speed?: Float64Array;
}

export const DEFAULT_AUROC_SETTINGS = {
  /** `rest`: each behavior against all other frames. `behavior`: `pairA` against `pairB` only; other frames are left out. */
  compare: 'rest' as 'rest' | 'behavior',
  pairA: '',
  pairB: '',
  /** Behaviors left out of the run, by label. Behaviors with too few frames start out left out. */
  unselected: [] as string[],
  method: 'circular' as 'circular' | 'speed',
  /** auto_null_timescale, or the smallest circular shift in seconds. */
  shiftAuto: true,
  minShiftS: 20,
  nShuffles: 1000,
  seed: 0,
  alpha: 0.05,
  /** Correction across the selected behaviors within each cell. */
  correction: 'max_stat' as 'none' | 'max_stat',
  /** Leave out frames below `minSpeed`, in behavior and reference alike. Off: auROC keeps every frame. */
  speedFilter: false,
  /** cm/s. auROC's own value: not shared with Preprocess or Place cells. */
  minSpeed: 2,
  match: { ...DEFAULT_MATCH } as MatchOptions,
  /** Time bins before auROC: off (every frame), auto (suggested from the data) or manual (`binS`). */
  binMode: 'off' as 'off' | 'auto' | 'manual',
  /** Bin length in seconds when `binMode` is not off; follows the suggestion in auto mode. 0 = frames. */
  binS: 0,
};
/** Valid range and name of each numeric setting. */
export const AUROC_RANGES: Record<
  'nShuffles' | 'alpha' | 'seed' | 'minShiftS' | 'minSpeed' | 'binS',
  Range & { name: string }
> = {
  nShuffles: { name: 'Shuffles', min: 1, whole: true },
  alpha: { name: 'Alpha', min: 0.001, max: 0.5 },
  seed: { name: 'Random seed', min: 0, whole: true },
  minShiftS: { name: 'Minimum shift', min: 0.5 },
  minSpeed: { name: 'Minimum speed', min: 0 },
  binS: { name: 'Time bin', min: 0.01 },
};

/** Settings the run would use that are outside their range, as reasons. */
export function aurocSettingIssues(s: typeof DEFAULT_AUROC_SETTINGS): string[] {
  const used: (keyof typeof AUROC_RANGES)[] = ['nShuffles', 'alpha', 'seed'];
  if (s.method === 'circular' && !s.shiftAuto) used.push('minShiftS');
  if (s.speedFilter) used.push('minSpeed');
  if (s.binMode === 'manual') used.push('binS');
  return used
    .map((k) => rangeIssue(AUROC_RANGES[k].name, s[k], AUROC_RANGES[k]))
    .filter((m): m is string => !!m);
}

export const [aurocSettings, setAurocSettings] = createStore({
  ...DEFAULT_AUROC_SETTINGS,
  match: { ...DEFAULT_MATCH },
});
export type AurocSettings = typeof DEFAULT_AUROC_SETTINGS;

/** Labels and position an auROC run reads with settings `s`. */
export function aurocUses(s: AurocSettings): Uses {
  const behaviors = [
    ...new Set(
      annotationResults()
        .filter((a) => a.id === 'behavior_annotations' && !a.error)
        .flatMap((a) => a.epochs.map((e) => e.label)),
    ),
  ];
  return {
    position: s.speedFilter || s.method === 'speed',
    grid: false,
    labels:
      s.compare === 'behavior'
        ? [s.pairA, s.pairB]
        : behaviors.filter((l) => !s.unselected.includes(l)),
  };
}

/** The behaviors left out at first: not marked measured, or with too few frames to test. */
export const aurocDefaultUnselected = (d: Pick<AurocData, 'labels' | 'info' | 'fs'>): string[] => {
  const min = minGroupSamples(d.fs);
  const notMeasured = aurocPreselected(d.labels);
  return d.labels.filter(
    (l, i) => notMeasured.includes(l) || d.info[i].during < min || d.info[i].outside < min,
  );
};

let aurocSeeded = false;
/** Sets the starting selection once, so other pages show it without the auROC page having been opened. */
export function seedAurocSelection(d: Pick<AurocData, 'labels' | 'info' | 'fs'>): void {
  if (aurocSeeded) return;
  aurocSeeded = true;
  setAurocSettings('unselected', aurocDefaultUnselected(d));
}

/** The analysis input, or an explanation of what is missing. */
export const aurocData = createMemo<AurocData | { error: string }>(() => {
  const n = placeNeural();
  const t = frameTimes();
  const ann = annotationResults().find((r) => r.id === 'behavior_annotations');
  if (!n) return { error: 'Load deconvolved neural data first.' };
  if (!t || t.length !== n.frames)
    return { error: 'Load neural timestamps that match the neural data.' };
  if (!ann || ann.error) return { error: ann?.error ?? 'Load behavior annotations first.' };
  const labels = [...new Set(ann.epochs.map((e) => e.label))];
  const pos = positionOnNeural();
  const mask = new Uint8Array(n.frames).fill(1);
  const minSpeed = aurocSettings.speedFilter ? aurocSettings.minSpeed : undefined;
  const excluded = { missingSpeed: 0, slow: 0, minSpeed };
  if (minSpeed !== undefined) {
    if (!(Number.isFinite(minSpeed) && minSpeed >= 0))
      return { error: 'Enter a minimum speed of 0 cm/s or more.' };
    if (!pos || pos.sx.length !== n.frames)
      return { error: `The speed filter needs position. ${positionIssue(true) ?? ''}`.trim() };
    // Speed can be missing where position exists (for example at the edges of the speed window), and a missing speed cannot be compared with the threshold.
    for (let i = 0; i < n.frames; i++) {
      if (!Number.isFinite(pos.speedAfter[i])) {
        mask[i] = 0;
        excluded.missingSpeed++;
      } else if (pos.speedAfter[i] < minSpeed) {
        mask[i] = 0;
        excluded.slow++;
      }
    }
  }
  const behaviors = behaviorFrames(ann.epochs, labels, t);
  if (prep.labelPadS > 0)
    labels.forEach((_, b) => {
      const row = Array.from(behaviors.subarray(b * n.frames, (b + 1) * n.frames), (v) => v === 1);
      dilateMask(row, n.fs, prep.labelPadS).forEach(
        (v, i) => (behaviors[b * n.frames + i] = v ? 1 : 0),
      );
    });
  const base: AurocInput = {
    neural: n.neural,
    cells: n.cells,
    frames: n.frames,
    fs: n.fs,
    behaviors,
    nBehaviors: labels.length,
    mask,
  };
  const { n1, n0 } = frameCounts(base);
  const info = labels.map((label, b) => {
    const eps = ann.epochs.filter((e) => e.label === label);
    return {
      label,
      duration: eps.reduce((s, e) => s + e.stop - e.start, 0),
      bouts: eps.length,
      during: n1[b],
      outside: n0[b],
    };
  });
  const cellsMissing: number[] = [];
  for (let c = 0; c < n.cells; c++) {
    for (let i = 0; i < n.frames; i++)
      if (mask[i] && !Number.isFinite(n.neural[c * n.frames + i])) {
        cellsMissing.push(c);
        break;
      }
  }
  return {
    neural: n.neural,
    cellIds: n.cellIds,
    cells: n.cells,
    frames: n.frames,
    fs: n.fs,
    labels,
    behaviors,
    mask,
    excluded,
    info,
    cellsMissing,
    speed: pos && pos.sx.length === n.frames ? fillMissing(pos.speedAfter) : undefined,
  };
});

/** The behavior rows a run with `cfg` compares: the pair, or the selected behaviors. */
function comparedRows(data: AurocData, cfg: PlanSettings): number[] {
  if (cfg.compare === 'behavior' && data.labels.length >= 2) return pairIndexes(data, cfg);
  return data.labels.flatMap((l, i) => (cfg.unselected.includes(l) ? [] : [i]));
}

/** The time bin suggested for the loaded data and the current comparison (lib/auroc-bin.ts). */
export const aurocBinSuggestion = createMemo(() => {
  const d = aurocData();
  if ('error' in d) return undefined;
  return suggestAurocBin({ ...d, nBehaviors: d.labels.length }, comparedRows(d, aurocSettings));
});

/** The bin length (s) a run with these settings uses, or undefined when it keeps every frame. */
export const aurocBinOf = (s: Partial<Pick<AurocSettings, 'binMode' | 'binS'>>) =>
  s.binMode && s.binMode !== 'off' && s.binS && s.binS > 0 ? s.binS : undefined;

// In auto mode the setting follows the suggestion, so both engines and the saved settings see the bin used.
createRoot(() =>
  createEffect(() => {
    if (aurocSettings.binMode !== 'auto') return;
    const b = aurocBinSuggestion()?.binS ?? 0;
    if (b !== aurocSettings.binS) setAurocSettings('binS', b);
  }),
);

/** What a finished run used and found. */
export interface AurocOutcome {
  labels: string[];
  info: BehaviorInfo[];
  cellIds: number[];
  /** The input the run used (selected behaviors only), kept to recompute one cell's shifted values. */
  input: AurocInput;
  result: AurocResult;
  /** Cells with a missing neural value (Not evaluated), as indexes into `cellIds`. */
  cellsMissing: number[];
  /** The shifts drawn for the run, with the seed and mask they came from: enough to reproduce every draw. */
  shifts: Int32Array;
  uniqueShifts: number;
  minShiftS: number;
  timescale?: AurocMinShift;
  matched?: MatchedDraw;
  excluded: AurocData['excluded'];
  /** The behavior every row was compared against, in a behavior-against-behavior run; otherwise absent (all other frames). */
  against?: string;
  seconds: number;
  settings: AurocSettings;
  /** The Preprocess settings this run used. */
  prep: typeof DEFAULT_PREP;
  /** What the run read beyond its settings (browser runs; a framework run is checked by its hash). */
  deps?: Record<string, unknown>;
  /** Which engine made the numbers. */
  engine: EngineId;
  /** The saved run behind a framework outcome. */
  record?: RunRecord;
  /** The shifted values a framework run saved (shuffle x cell x behavior); the null histograms read these. */
  draws?: SavedDraws;
  /** False when the shifted values were not kept, so the null histograms cannot be drawn. */
  nullKept: boolean;
}

export type AurocStatus =
  | { kind: 'idle' }
  | {
      kind: 'running';
      step: string;
      done: number;
      total: number;
      unit?: 'cells' | 'shuffles' | 'percent';
    }
  | { kind: 'error'; message: string };
export const [aurocStatus, setAurocStatus] = createSignal<AurocStatus>({ kind: 'idle' });

/** "3 of 12 cells" style progress text; empty when the run cannot say how far along it is. */
export const aurocProgressText = (s: Extract<AurocStatus, { kind: 'running' }>): string =>
  s.total <= 1
    ? ''
    : s.unit === 'percent'
      ? `${s.done}%`
      : `${s.done} of ${s.total} ${s.unit ?? 'cells'}`;
export const [aurocOutcome, setAurocOutcome] = createSignal<AurocOutcome | undefined>();
export const [aurocShowResults, setAurocShowResults] = createSignal(false);

let pool: WorkerPool<AurocPoolJob> | undefined;
let nextJob = 1;
/** A framework run is in flight (its progress comes from `active()`). */
let frameworkRunning = false;

/** Stops a run: a framework run is cancelled through the bridge, browser workers are terminated. */
export function cancelAurocRun(): void {
  if (frameworkRunning) {
    void cancelRun();
    return;
  }
  pool?.dispose();
  pool = undefined;
  setAurocStatus({ kind: 'idle' });
}
onClear(() => {
  setAurocSettings(reconcile({ ...DEFAULT_AUROC_SETTINGS, match: { ...DEFAULT_MATCH } }));
  aurocSeeded = false;
  cancelAurocRun();
  setAurocOutcome(undefined);
  setAurocShowResults(false);
});

type Make = (done: (r: never) => void, jobId: number) => Record<string, unknown>;
function submit<T>(
  make: (done: (r: T) => void, jobId: number) => Record<string, unknown>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const jobId = nextJob++;
    pool!.dispatch({
      jobId,
      onCancelled: () => reject(new Error('cancelled')),
      onError: (m: string) => reject(new Error(m)),
      ...(make as Make)(resolve as never, jobId),
    } as AurocPoolJob);
  });
}

/** The two behaviors of a behavior-against-behavior comparison: the chosen ones, else the first two. */
export function pairIndexes(
  data: Pick<AurocData, 'labels'>,
  cfg: Pick<AurocSettings, 'pairA' | 'pairB'>,
): [number, number] {
  const a = Math.max(0, data.labels.indexOf(cfg.pairA));
  const b = data.labels.indexOf(cfg.pairB);
  return [a, b >= 0 && b !== a ? b : a === 0 ? 1 : 0];
}

type PlanSettings = Pick<AurocSettings, 'compare' | 'pairA' | 'pairB' | 'unselected'> &
  Partial<Pick<AurocSettings, 'binMode' | 'binS'>> & {
    /** Seconds left out on both sides of each behavior's own edges; default 2 sigma of the Preprocess event smoothing. */
    guardS?: number;
  };

/** Rows `rows` of a per-behavior mask with `frames` columns, as a new array. */
const pickRows = (mask: Uint8Array, frames: number, rows: number[]) =>
  Uint8Array.from(
    { length: rows.length * frames },
    (_, i) => mask[rows[Math.floor(i / frames)] * frames + (i % frames)],
  );

/**
 * What one run tests: the input, a label and frame counts for each row, and the behavior compared against.
 * Against all other frames, each selected behavior is a row on the Preprocess frame selection. Against another
 * behavior, there is one row (A against B) on the frames in exactly one of the two; frames in neither are left out.
 * Each row has its own comparison mask (`behaviorMask`): the frames near the behavior's own edges are left out
 * when the events are smoothed (guard, `guardMasks`), A against B keeps only the frames in exactly one of the two,
 * and a bin that straddles the behavior's edge is left out for that behavior only (`rebinAuroc`).
 * The shared mask stays the frame selection.
 */
export function aurocPlan(data: AurocData, cfg: PlanSettings) {
  const binS = aurocBinOf(cfg);
  const pair = cfg.compare === 'behavior' && data.labels.length >= 2;
  const nb = data.labels.length;
  const [pa, pb] = pair ? pairIndexes(data, cfg) : [-1, -1];
  // Frame-level per-behavior masks: the guard, and for A against B the frames in exactly one of the two.
  const guardS = cfg.guardS ?? 2 * prep.eventSigmaS;
  let full: Uint8Array | undefined =
    guardS > 0 ? guardMasks(data.behaviors, nb, data.frames, data.fs, guardS) : undefined;
  if (pair) {
    full ??= new Uint8Array(nb * data.frames).fill(1);
    for (let t = 0; t < data.frames; t++)
      if (data.behaviors[pa * data.frames + t] === data.behaviors[pb * data.frames + t])
        full[pa * data.frames + t] = 0;
  }
  // Binned: every count below is in bins, and the run tests bins instead of frames.
  if (binS) {
    const binned = rebinAuroc(
      { ...data, nBehaviors: nb, behaviorMask: full },
      binS,
      pair ? [pa] : comparedRows(data, cfg),
    );
    data = binned;
    full = binned.behaviorMask;
  }
  const { frames } = data;
  const row = (b: number) => data.behaviors.subarray(b * frames, (b + 1) * frames);
  const base = { neural: data.neural, cells: data.cells, frames, fs: data.fs };
  if (pair) {
    const rows = Uint8Array.from(row(pa));
    const input: AurocInput = {
      ...base,
      behaviors: rows,
      nBehaviors: 1,
      mask: data.mask,
      behaviorMask: full && pickRows(full, frames, [pa]),
    };
    const { n1, n0 } = frameCounts(input);
    const { duration, bouts } = data.info[pa];
    const info = [
      {
        label: `${data.labels[pa]} vs ${data.labels[pb]}`,
        duration,
        bouts,
        during: n1[0],
        outside: n0[0],
      },
    ];
    return {
      input,
      labels: [info[0].label],
      info,
      against: data.labels[pb],
      speed: data.speed,
      binS,
      eligible: data.mask,
    };
  }
  const idx = data.labels.flatMap((l, i) => (cfg.unselected.includes(l) ? [] : [i]));
  const rows = new Uint8Array(idx.length * frames);
  idx.forEach((b, j) => rows.set(row(b), j * frames));
  const input: AurocInput = {
    ...base,
    behaviors: rows,
    nBehaviors: idx.length,
    mask: data.mask,
    behaviorMask: full && pickRows(full, frames, idx),
  };
  const { n1, n0 } = frameCounts(input);
  return {
    input,
    labels: idx.map((b) => data.labels[b]),
    info: idx.map((b, j) => ({ ...data.info[b], during: n1[j], outside: n0[j] })),
    against: undefined,
    speed: data.speed,
    binS,
    /** Frames (or bins) kept by frame selection, before the comparison leaves any out. */
    eligible: data.mask,
  };
}

/** The browser engine: the TypeScript port runs the cells on workers. */
async function runAurocBrowser(): Promise<void> {
  const data = aurocData();
  if ('error' in data) {
    setAurocStatus({ kind: 'error', message: data.error });
    return;
  }
  const prepUsed = { ...prep };
  const cfg = {
    ...aurocSettings,
    unselected: [...aurocSettings.unselected],
    match: { ...aurocSettings.match },
  };
  const deps = runDeps(aurocUses(cfg));
  const { input, labels, info, against, speed } = aurocPlan(data, cfg);
  if (!labels.length) {
    setAurocStatus({ kind: 'error', message: 'Select at least one behavior.' });
    return;
  }
  if (cfg.method === 'speed' && !speed) {
    setAurocStatus({ kind: 'error', message: 'Speed matching needs a loaded position file.' });
    return;
  }
  const t0 = performance.now();
  const started = new Date();
  cancelAurocRun();
  pool = createAurocWorkerPool();
  const mine = pool;
  const progress = (step: string, done = 0, total = 1) =>
    setAurocStatus({ kind: 'running', step, done, total });
  try {
    progress('Choosing the minimum shift from the data');
    const timescale = cfg.shiftAuto
      ? await submit<AurocMinShift>((onComplete) => ({ kind: 'timescale', input, onComplete }))
      : undefined;
    const minShiftS = timescale?.minShiftS ?? cfg.minShiftS;
    progress(cfg.method === 'speed' ? 'Finding shifts that match speed' : 'Drawing shifts');
    const draw = await submit<import('../workers/auroc-types.ts').ShiftDraw>((onComplete) => ({
      kind: 'shifts',
      input,
      minShift: Math.round(minShiftS * input.fs),
      nShuffles: cfg.nShuffles,
      seed: cfg.seed,
      match: cfg.method === 'speed' ? { speed: speed!, options: { ...cfg.match } } : undefined,
      onComplete,
    }));

    const batch = Math.max(1, Math.min(8, Math.ceil(input.cells / (mine.size * 4))));
    const doneBy = new Map<number, number>();
    progress('Testing cells against time-shifted data', 0, input.cells);
    const starts = Array.from({ length: Math.ceil(input.cells / batch) }, (_, i) => i * batch);
    const parts = await Promise.all(
      starts.map((from) => {
        const to = Math.min(from + batch, input.cells);
        return submit<AurocResult>((onComplete, jobId) => ({
          kind: 'cells',
          input: {
            ...input,
            cells: to - from,
            neural: input.neural.subarray(from * input.frames, to * input.frames),
          },
          shifts: draw.shifts,
          correction: cfg.correction,
          onProgress: (d: number) => {
            doneBy.set(jobId, d);
            progress(
              'Testing cells against time-shifted data',
              [...doneBy.values()].reduce((a, b) => a + b, 0),
              input.cells,
            );
          },
          onComplete,
        }));
      }),
    );
    const cat = (pick: (p: AurocResult) => Float64Array) => {
      const out = new Float64Array(parts.reduce((n, p) => n + pick(p).length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(pick(p), at);
        at += pick(p).length;
      }
      return out;
    };
    const outcome: AurocOutcome = {
      labels,
      info,
      against,
      cellIds: data.cellIds,
      input,
      result: {
        observed: cat((p) => p.observed),
        pRaw: cat((p) => p.pRaw),
        pAdj: cat((p) => p.pAdj),
        tiedPairs: cat((p) => p.tiedPairs ?? new Float64Array(0)),
      },
      cellsMissing: data.cellsMissing,
      shifts: draw.shifts,
      uniqueShifts: draw.unique,
      minShiftS,
      timescale,
      matched: draw.matched,
      excluded: data.excluded,
      seconds: (performance.now() - t0) / 1000,
      settings: cfg,
      prep: prepUsed,
      deps,
      engine: 'browser',
      nullKept: true,
    };
    setAurocOutcome(outcome);
    // Saved like a framework run, so it is listed in Results and survives a reload.
    void saveBrowserRun({
      analysis: 'auroc',
      settings: outcome.settings,
      seed: outcome.settings.seed,
      files: {
        'auroc.csv': aurocCsv(outcome),
        'metadata.json': JSON.stringify(aurocMetadata(outcome), null, 2),
      },
      started,
    }).catch(() => undefined);

    cache.clear();
    setAurocShowResults(true);
    setAurocStatus({ kind: 'idle' });
  } catch (e) {
    if (pool !== mine) return; // cancelled
    setAurocStatus({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    if (pool === mine) {
      mine.dispose();
      pool = undefined;
    }
  }
}

const cache = new Map<string, Float64Array>();

/**
 * The shifted auROC values of one cell, shuffles x behaviors. Browser runs recompute them from the
 * run's stored shifts, mask and neural data, so they are exactly the draws the p-values came from
 * (cached per cell). Framework runs return the draws the run saved.
 */
export function shiftedValues(out: AurocOutcome, cellIndex: number): Float64Array {
  // A framework run saved its draws: read them, never recompute.
  if (out.engine === 'framework')
    return out.draws ? savedDrawsOfCell(out.draws, cellIndex) : new Float64Array(0);
  const key = `${cellIndex}`;
  let v = cache.get(key);
  if (!v) {
    v = shiftedAurocCell(out.input, cellIndex, out.shifts, minGroupSamples(out.input.fs));
    cache.set(key, v);
  }
  return v;
}

/** The automatic minimum shift for the current data and selection, worked out on a worker before the run. */
export const [autoShift, setAutoShift] = createSignal<AurocMinShift | undefined>();
/** Why the automatic minimum shift could not be worked out, or undefined. */
export const [autoShiftError, setAutoShiftError] = createSignal<string | undefined>();
let estimateId = 0;
export function estimateMinShift(input: AurocInput): void {
  const mine = ++estimateId;
  setAutoShift(undefined);
  setAutoShiftError(undefined);
  if (!input.nBehaviors) return;
  const p = createAurocWorkerPool();
  p.dispatch({
    jobId: nextJob++,
    kind: 'timescale',
    input,
    onComplete: (r: AurocMinShift) => {
      if (mine === estimateId) setAutoShift(r);
      p.dispose();
    },
    onCancelled: () => p.dispose(),
    onError: (message: string) => {
      if (mine === estimateId) setAutoShiftError(message);
      p.dispose();
    },
  } as AurocPoolJob);
}

// ---- the framework engine ---------------------------------------------------------------------

export interface AurocRunOptions {
  /** Saved as a Preview run: 50 shuffles unless `shuffles` says otherwise. Framework engine only. */
  preview?: boolean;
  /** The shuffle count of a preview (never more than the full analysis's). */
  shuffles?: number;
  /** Set only by "Run in browser engine": the framework is never replaced silently. */
  engine?: EngineId;
}

// Progress of a framework run comes from the bridge: shuffles when it reports them, else the
// fraction done, else no number.
function watchProgress(): void {
  createRoot(() => {
    createEffect(() => {
      const a = active();
      if (!frameworkRunning || a?.id !== 'auroc') return;
      const [done, total] = a.shuffles ?? [];
      const unit = a.shuffles ? 'shuffles' : a.fraction > 0 ? 'percent' : undefined;
      setAurocStatus({
        kind: 'running',
        step:
          a.phase === 'cancelling'
            ? 'Cancelling'
            : a.message || (a.phase === 'queued' ? 'Queued' : 'Running'),
        done: a.shuffles ? (done ?? 0) : Math.round(a.fraction * 100),
        total: a.shuffles ? (total ?? 1) : unit ? 100 : 1,
        unit,
      });
    });
  });
}

type SavedSettings = {
  analysis?: Partial<AurocSettings>;
  prep?: Partial<typeof DEFAULT_PREP>;
};

/** The settings a record saved, over the defaults (values an automatic choice replaced are not saved). */
export function savedAurocSettings(record: RunRecord): AurocSettings {
  const a = ((record.gui.settings ?? {}) as SavedSettings).analysis ?? {};
  return {
    ...DEFAULT_AUROC_SETTINGS,
    ...a,
    unselected: [...(a.unselected ?? [])],
    match: { ...DEFAULT_MATCH, ...a.match },
  };
}

/** The results of a saved framework run in the shape the results views read. No computation. */
export async function aurocOutcomeFromRun(record: RunRecord): Promise<AurocOutcome> {
  const data = aurocData();
  if ('error' in data) throw new Error(data.error);
  const cfg = savedAurocSettings(record);
  const src = runSource(record.run_id);
  const fw = await aurocFromFramework(src, cfg.minShiftS);
  // Rebuild the input with the behaviors the run used, in its order.
  const { input, info: plannedInfo } = aurocPlan(data, {
    ...cfg,
    compare: 'rest',
    unselected: data.labels.filter((l) => !fw.labels.includes(l)),
  });
  const info: BehaviorInfo[] = fw.labels.map((label, b) => {
    const planned = plannedInfo.find((i) => i.label === label);
    const during = fw.nInState[b] ?? 0;
    return {
      label,
      duration: planned?.duration ?? 0,
      bouts: planned?.bouts ?? 0,
      during,
      outside: Math.max(0, fw.framesUsed - during),
    };
  });
  const ids = (await src.manifest()).results.find((r) => r.name === 'auroc')?.cell_ids?.map(Number);
  const cellIds = ids?.every(Number.isFinite) ? ids : data.cellIds;
  const sameCells =
    cellIds.length === data.cellIds.length && cellIds.every((id, i) => id === data.cellIds[i]);
  const rows = cellIds.map((id) => data.cellIds.indexOf(id));
  const speedFilterSame =
    cfg.speedFilter === (data.excluded.minSpeed !== undefined) &&
    (!cfg.speedFilter || cfg.minSpeed === data.excluded.minSpeed);
  return {
    labels: fw.labels,
    info,
    cellIds,
    input: sameCells
      ? input
      : {
          ...input,
          cells: cellIds.length,
          neural: rows.every((r) => r >= 0)
            ? Float32Array.from(
                { length: cellIds.length * input.frames },
                (_, k) =>
                  input.neural[
                    rows[Math.floor(k / input.frames)] * input.frames + (k % input.frames)
                  ],
              )
            : new Float32Array(0), // the loaded recording lacks some of the run's cells
        },
    result: fw.result,
    cellsMissing: sameCells
      ? data.cellsMissing
      : rows.flatMap((r, i) => (data.cellsMissing.includes(r) ? [i] : [])),
    shifts: fw.shifts,
    uniqueShifts: fw.uniqueShifts,
    minShiftS: fw.minShiftS,
    timescale: fw.timescale,
    matched: fw.matched,
    excluded: speedFilterSame
      ? data.excluded
      : { missingSpeed: 0, slow: 0, minSpeed: cfg.speedFilter ? cfg.minSpeed : undefined },
    seconds: secondsBetween(record.created_utc, record.finished_utc),
    settings: cfg,
    prep: { ...DEFAULT_PREP, ...((record.gui.settings ?? {}) as SavedSettings).prep },
    engine: 'framework',
    record,
    draws: fw.draws,
    nullKept: !!fw.draws,
  };
}

/** "Load these settings": copy a saved run's settings into the setup. Only settings the run saved are changed. */
export function loadAurocSettings(record: RunRecord): void {
  const a = ((record.gui.settings ?? {}) as SavedSettings).analysis ?? {};
  const { match, unselected, ...own } = a;
  setAurocSettings(
    Object.fromEntries(Object.entries(own).filter(([k]) => k in DEFAULT_AUROC_SETTINGS)),
  );
  if (unselected) setAurocSettings('unselected', [...unselected]);
  if (match) setAurocSettings('match', { ...DEFAULT_MATCH, ...match });
}

const failureText = (rec: RunRecord) =>
  rec.errors[0]?.message?.split('\n').filter(Boolean).at(-1) ?? 'The run failed.';

async function runAurocFramework(scope: 'full' | 'preview', shuffles?: number): Promise<void> {
  if (!frameworkReady()) {
    setAurocStatus({
      kind: 'error',
      message: `Python engine not running. Start it with: ${START_COMMAND}`,
    });
    return;
  }
  if (active()) {
    setAurocStatus({
      kind: 'error',
      message: 'Another analysis is running. Wait for it to finish.',
    });
    return;
  }
  const data = aurocData();
  if ('error' in data) {
    setAurocStatus({ kind: 'error', message: data.error });
    return;
  }
  frameworkRunning = true;
  setAurocStatus({ kind: 'running', step: 'Uploading inputs', done: 0, total: 1 });
  try {
    const record = await runAnalysis('auroc', scope, { shuffles });
    if (!record) {
      setAurocStatus({ kind: 'error', message: lastError()?.message ?? 'The run did not start.' });
    } else if (record.status === 'cancelled') {
      setAurocStatus({ kind: 'idle' });
    } else if (record.status === 'failed' || record.status === 'partial') {
      setAurocStatus({ kind: 'error', message: failureText(record) });
    } else {
      setAurocOutcome(await aurocOutcomeFromRun(record));
      setAurocShowResults(true);
      setAurocStatus({ kind: 'idle' });
    }
  } catch (e) {
    setAurocStatus({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    frameworkRunning = false;
  }
}

/**
 * Run auROC. The engine follows the settings (lib/engine.ts); asking for the browser engine is
 * always an explicit choice made on the page.
 */
export async function runAuroc(options: AurocRunOptions = {}): Promise<void> {
  if (aurocSettingIssues(aurocSettings).length) return;
  const engine = options.engine ?? engineFor('auroc');
  if (engine === 'browser') return runAurocBrowser();
  return runAurocFramework(options.preview ? 'preview' : 'full', options.shuffles);
}

// A saved framework run is shown without recomputing: the opened run, else the latest, unless a
// browser result made in this session is on screen and nothing was opened explicitly.
function watchSaved(): void {
  createRoot(() => {
    createEffect(
      on(
        // the data must be loaded to show a result, so a late load shows it too
        () => [openedRun('auroc') ?? latest.auroc?.run_id, !('error' in aurocData())] as const,
        async ([runId, dataReady]) => {
          if (!runId || !dataReady || frameworkRunning) return;
          const shown = aurocOutcome();
          const explicit = !!openedRun('auroc');
          if (shown?.record?.run_id === runId || (shown && !shown.record && !explicit)) return;
          const record = explicit
            ? (history().find((r) => r.run_id === runId) ?? latest.auroc)
            : latest.auroc;
          if (
            !record ||
            record.engine !== 'framework' ||
            record.status !== 'ok' ||
            record.run_id !== runId
          )
            return;
          try {
            setAurocOutcome(await aurocOutcomeFromRun(record));
            if (explicit) setAurocShowResults(true);
          } catch (e) {
            if (explicit)
              setAurocStatus({
                kind: 'error',
                message: e instanceof Error ? e.message : String(e),
              });
          }
        },
      ),
    );
  });
}

let watching = false;
/** Start following a run's progress and showing saved framework runs. Idempotent; the pages call it. */
export function watchAurocRuns(): void {
  if (watching) return;
  watching = true;
  watchProgress();
  watchSaved();
}
