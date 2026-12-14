import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from 'solid-js';
import { aurocNullSpec } from '../lib/plot-builders.ts';
import { EditPlotButton } from './results/PlotEditor.tsx';
import { Portal } from 'solid-js/web';
import { Heatmap } from './AurocPopulationHeatmap.tsx';
import { BehaviorSummary } from './AurocPopulationSummary.tsx';
import { Header } from './AurocResultsHeader.tsx';
import { type Response } from '../lib/auroc.ts';
import { aurocCsv, aurocMetadata } from '../lib/auroc-export.ts';
import {
  aurocProgressText,
  aurocStatus,
  cancelAurocRun,
  loadAurocSettings,
  runAuroc,
  shiftedValues,
  type AurocOutcome,
} from '../lib/auroc-run.ts';
import { aurocChanges } from '../lib/auroc-view.ts';
import { bridge } from '../lib/bridge-client.ts';
import { bridgeReady } from '../lib/bridge-status.ts';
import { BROWSER_ENGINE_TEXT, engineText, frameworkReady, runMatch } from '../lib/engine.ts';
import { download } from '../lib/export-figure.ts';
import { openedRun, takePlotRequest } from '../lib/results-nav.ts';
import { latest } from '../lib/runs.ts';
import {
  aurocOf,
  pAdjOf,
  pRawOf,
  guardText,
  TIED_PAIRS_NOTE,
  tiedOf,
  rankedCells,
  responseAt,
  RESPONSES,
  RESPONSE_LABEL,
  strength,
  summarize,
} from '../lib/auroc-view.ts';
import { downloadText } from '../lib/place-export.ts';
import { deconvolved, footprints } from '../lib/store.ts';
import { Footprint } from './FootprintStrip.tsx';
import { createSize } from './QcParts.tsx';
import { InfoTip } from './InfoTip.tsx';
import { Popover } from './Popover.tsx';
import { behaviorColor } from './AurocPanel.tsx';
import { fitToWindow } from './QcPanel.tsx';
import { RunDetailsBody } from './results/RunDetails.tsx';
import { RunBanner } from './results/RunBanner.tsx';
import { SavedRunBar } from './results/SavedRunBar.tsx';
import { openPrepPopup } from '../lib/qc-popup-view.ts';
import { CloseX } from '../components/CloseX.tsx';
import { Pill } from '../components/Pill.tsx';

type View = 'inspector' | 'heatmap' | 'summary';
const VIEWS: [View, string][] = [
  ['inspector', 'Cell inspector'],
  ['heatmap', 'Population heatmap'],
  ['summary', 'Population summary'],
];
type Sort = 'overall' | 'strength' | 'auroc' | 'cell';
type Filter = Response | 'all';
// Cells per page of the list: as many rows as fit, set from the list's height.
const [cellPage, setCellPage] = createSignal(10);
const CELL_ROW_PX = 27;
// Rows per page of the heatmap: as many as fit the height of its plot.
export const [heatRows, setHeatRows] = createSignal(20);

export const num = (v: number, d = 3) => (Number.isNaN(v) ? '–' : v.toFixed(d));
export const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const respClass = (r: Response) => `cb-resp cb-resp--${r.replace(' ', '-')}`;
export const Resp = (props: { r: Response }): JSX.Element => (
  <span class={respClass(props.r)}>{RESPONSE_LABEL[props.r]}</span>
);

/** What the response labels mean. Shown in the Response tip and in the plots' reading notes. */
export const RESPONSE_NOTE = (
  <>
    <p>
      A cell-behavior pair is <strong>Higher activity</strong> when the adjusted p-value (the
      uncorrected p-value with no correction) is below α and auROC is above 0.5, and{' '}
      <strong>Lower activity</strong> when it is below α and auROC is below 0.5. Otherwise it is{' '}
      <strong>Not significant</strong>. <strong>Not evaluated</strong> means auROC was undefined:
      the cell has a missing neural value among the included frames, or the behavior has less than 1
      s of included frames during or outside it.
    </p>
    <p>
      Higher and Lower describe neural values during the behavior relative to the reference group.
      They do not imply a mechanism.
    </p>
    <p>
      Not significant is not evidence of no relationship. A direction is shown only for significant
      results; symbols and labels follow the adjusted p-value, never color.
    </p>
  </>
);

/** A "How to read this plot" link that opens its explanation in a popover. */
export function HowTo(props: {
  title: string;
  /** What is explained: a plot unless said otherwise. */
  what?: 'plot' | 'table';
  children: JSX.Element;
}): JSX.Element {
  const [open, setOpen] = createSignal(false);
  let btn!: HTMLButtonElement;
  return (
    <>
      <button
        ref={btn}
        type="button"
        class="cb-link cb-ar-how"
        aria-haspopup="dialog"
        aria-expanded={open()}
        onClick={() => setOpen(!open())}
      >
        How to read this {props.what ?? 'plot'}
      </button>
      <Show when={open()}>
        <Popover
          anchor={btn}
          onClose={() => setOpen(false)}
          width={380}
          label={`How to read: ${props.title}`}
          class="cb-ar-pop"
        >
          {props.children}
        </Popover>
      </Show>
    </>
  );
}

/** A dialog over the page. Escape, the backdrop or the close button closes it, and focus goes back to where it was. */
export function Modal(props: {
  title: string;
  onClose: () => void;
  size?: 'wide';
  children: JSX.Element;
}): JSX.Element {
  let close!: HTMLButtonElement;
  let box!: HTMLDivElement;
  const opener = document.activeElement as HTMLElement | null;
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return props.onClose();
    if (e.key !== 'Tab') return;
    const f = [
      ...box.querySelectorAll<HTMLElement>('button, select, input, a[href], [tabindex="0"]'),
    ];
    const [first, last] = [f[0], f[f.length - 1]];
    if (e.shiftKey && document.activeElement === first) last.focus();
    else if (!e.shiftKey && document.activeElement === last) first.focus();
    else return;
    e.preventDefault();
  };
  onMount(() => {
    close.focus();
    document.addEventListener('keydown', key);
  });
  onCleanup(() => {
    document.removeEventListener('keydown', key);
    opener?.focus();
  });
  return (
    <Portal>
      <div class="cb-overlay" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
        <div
          ref={box}
          class="cb-overlay__box cb-ar-modal"
          classList={{ 'cb-ar-modal--wide': props.size === 'wide' }}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
        >
          <div class="cb-plot__head">
            <h3>{props.title}</h3>
            <CloseX ref={(el) => (close = el)} onClick={props.onClose} />
          </div>
          <div class="cb-ar-modal__body">{props.children}</div>
        </div>
      </div>
    </Portal>
  );
}

/** "a–b of n" with previous and next page buttons. */
export function Pager(props: {
  page: number;
  pages: number;
  size: number;
  n: number;
  onPage: (p: number) => void;
}): JSX.Element {
  const from = () => (props.n ? props.page * props.size + 1 : 0);
  const to = () => Math.min(props.n, (props.page + 1) * props.size);
  return (
    <div class="cb-pager">
      <span class="cb-muted" aria-live="polite">
        {from()}–{to()} of {props.n}
      </span>
      <button
        class="btn-secondary btn-small"
        aria-label="Previous page"
        disabled={props.page <= 0}
        onClick={() => props.onPage(props.page - 1)}
      >
        Prev
      </button>
      <span class="cb-muted">
        {props.page + 1} / {props.pages}
      </span>
      <button
        class="btn-secondary btn-small"
        aria-label="Next page"
        disabled={props.page >= props.pages - 1}
        onClick={() => props.onPage(props.page + 1)}
      >
        Next
      </button>
    </div>
  );
}

/** A short list shown a page at a time, with its own page buttons when it needs them. */
export function Paged<T>(props: {
  items: T[];
  size: number;
  children: (rows: T[]) => JSX.Element;
}): JSX.Element {
  const [p, setP] = createSignal(0);
  const pages = () => Math.max(1, Math.ceil(props.items.length / props.size));
  const page = () => Math.min(p(), pages() - 1);
  return (
    <>
      {props.children(props.items.slice(page() * props.size, (page() + 1) * props.size))}
      <Show when={pages() > 1}>
        <Pager
          page={page()}
          pages={pages()}
          size={props.size}
          n={props.items.length}
          onPage={setP}
        />
      </Show>
    </>
  );
}

/** Percentile with linear interpolation, like numpy's default. */
function percentile(sorted: number[], q: number): number {
  const pos = (q / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo);
}

/**
 * Observed auROC against the auROC of the time-shifted data. Bars, reference lines, the observed line and its label
 * all use one x scale, and the label flips to the left of the line near the right edge so it is never cut off.
 */
/** A box that fills its space and draws its child at the box's pixel size, so text keeps its size. */
export function Fit(props: {
  height?: number;
  children: (w: number, h: number) => JSX.Element;
}): JSX.Element {
  const [size, measure] = createSize();
  return (
    <div
      class="cb-ar-fit"
      classList={{ 'cb-ar-fit--fill': props.height === undefined }}
      style={props.height ? { height: `${props.height}px` } : undefined}
      ref={measure}
    >
      <Show when={size().w > 0 && size()} keyed>
        {(s) => props.children(s.w, s.h)}
      </Show>
    </div>
  );
}

function ShiftHistogram(props: {
  draws: number[];
  observed: number;
  alpha: number;
  w?: number;
  h?: number;
}): JSX.Element {
  const [W, H, L, R, T, B] = [props.w ?? 560, props.h ?? 230, 12, 16, 28, 36];
  const finite = () => props.draws.filter(Number.isFinite).sort((a, b) => a - b);
  const domain = (): [number, number] => {
    const f = finite();
    const lo = Math.min(f[0] ?? 0.5, props.observed, 0.5);
    const hi = Math.max(f[f.length - 1] ?? 0.5, props.observed, 0.5);
    const pad = (hi - lo) * 0.06 || 0.05;
    return [lo - pad, hi + pad];
  };
  const x = (v: number) => L + ((v - domain()[0]) / (domain()[1] - domain()[0])) * (W - L - R);
  const bins = createMemo(() => {
    const NB = 40;
    const [lo, hi] = domain();
    const counts = new Array<number>(NB).fill(0);
    for (const v of finite()) counts[Math.min(NB - 1, Math.floor(((v - lo) / (hi - lo)) * NB))]++;
    return { counts, w: (hi - lo) / NB, max: Math.max(1, ...counts) };
  });
  const y = (c: number) => T + (1 - c / bins().max) * (H - T - B);
  const ref = () => {
    const f = finite();
    return f.length
      ? ([
          percentile(f, (100 * props.alpha) / 2),
          percentile(f, 100 - (100 * props.alpha) / 2),
        ] as const)
      : undefined;
  };
  const ticks = () => {
    const [lo, hi] = domain();
    const step = hi - lo > 0.5 ? 0.1 : hi - lo > 0.25 ? 0.05 : 0.02;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(+v.toFixed(3));
    return out;
  };
  const flip = () => x(props.observed) > W * 0.7;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      class="cb-auroc-hist"
      role="img"
      aria-label={`Observed auROC ${num(props.observed)} against ${finite().length} time-shifted values`}
    >
      <Show when={ref()}>
        {(r) => (
          <rect x={x(r()[0])} y={T} width={x(r()[1]) - x(r()[0])} height={H - T - B} fill="#8884" />
        )}
      </Show>
      <For each={bins().counts}>
        {(c, i) => (
          <rect
            x={x(domain()[0] + i() * bins().w) + 0.5}
            y={y(c)}
            width={Math.max(1, x(domain()[0] + bins().w) - x(domain()[0]) - 1)}
            height={H - B - y(c)}
            fill="#9a9a9a"
          />
        )}
      </For>
      <Show when={ref()}>
        {(r) => (
          <>
            <line
              x1={x(r()[0])}
              x2={x(r()[0])}
              y1={T}
              y2={H - B}
              stroke="#555"
              stroke-dasharray="4 3"
            />
            <line
              x1={x(r()[1])}
              x2={x(r()[1])}
              y1={T}
              y2={H - B}
              stroke="#555"
              stroke-dasharray="4 3"
            />
          </>
        )}
      </Show>
      <line
        x1={x(props.observed)}
        x2={x(props.observed)}
        y1={T - 4}
        y2={H - B}
        stroke="#e8851a"
        stroke-width="3"
      />
      <text
        x={x(props.observed) + (flip() ? -6 : 6)}
        y={T - 10}
        text-anchor={flip() ? 'end' : 'start'}
        font-size="13"
        font-weight="600"
        fill="#c56a0a"
      >
        Observed {num(props.observed)}
      </text>
      <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="#999" />
      <For each={ticks()}>
        {(v) => (
          <text x={x(v)} y={H - B + 16} text-anchor="middle" font-size="12" fill="currentColor">
            {v}
          </text>
        )}
      </For>
      <text x={(L + W - R) / 2} y={H - 4} text-anchor="middle" font-size="12" fill="currentColor">
        auROC of time-shifted data
      </text>
    </svg>
  );
}

/**
 * auROC of one cell for each listed behavior on the 0 to 1 axis; filled when significant. Dots only: the
 * framework does not compute intervals for auROC. Row, dot and text share one row position.
 */
function Lollipops(props: {
  out: AurocOutcome;
  c: number;
  rows: number[];
  w: number;
}): JSX.Element {
  const [W, R, ROW] = [props.w, 24, 24];
  const L = Math.min(150, Math.round(W * 0.4));
  const fit = (t: string) => {
    const n = Math.floor((L - 14) / 7);
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const x = (v: number) => L + v * (W - L - R);
  return (
    <svg
      viewBox={`0 0 ${W} ${props.rows.length * ROW + 26}`}
      width={W}
      height={props.rows.length * ROW + 26}
      class="cb-auroc-lollipop"
      role="img"
      aria-label="auROC of this cell for each behavior"
    >
      <line x1={x(0.5)} x2={x(0.5)} y1={0} y2={props.rows.length * ROW} stroke="#999" />
      <For each={props.rows}>
        {(b, k) => {
          const a = () => aurocOf(props.out, props.c, b);
          const r = () => responseAt(props.out, props.c, b);
          const sig = () => r() === 'excited' || r() === 'inhibited';
          const color = () => (a() >= 0.5 ? '#e8851a' : '#6a3db8');
          const cy = ROW * k() + ROW / 2;
          return (
            <g>
              <text x={L - 10} y={cy + 4} text-anchor="end" font-size="12" fill="currentColor">
                <title>{props.out.labels[b]}</title>
                {fit(props.out.labels[b])}
              </text>
              <Show
                when={Number.isFinite(a())}
                fallback={
                  <text x={x(0.5) + 8} y={cy + 4} font-size="12" fill="currentColor">
                    Not evaluated
                  </text>
                }
              >
                <line
                  x1={x(0.5)}
                  x2={x(a())}
                  y1={cy}
                  y2={cy}
                  stroke={sig() ? color() : '#999'}
                  stroke-width="2.5"
                />
                <circle
                  cx={x(a())}
                  cy={cy}
                  r="6"
                  fill={sig() ? color() : 'var(--bg-primary, #fff)'}
                  stroke={sig() ? color() : '#777'}
                  stroke-width="2"
                />
              </Show>
            </g>
          );
        }}
      </For>
      <For each={[0, 0.5, 1]}>
        {(v) => (
          <text
            x={x(v)}
            y={props.rows.length * ROW + 18}
            text-anchor="middle"
            font-size="12"
            fill="currentColor"
          >
            {v}
          </text>
        )}
      </For>
    </svg>
  );
}

/** The cell's deconvolved events over the recording with the selected behavior's bouts and the excluded frames. */
function EventTrace(props: { out: AurocOutcome; c: number; b: number }): JSX.Element {
  const [W, H, TR] = [560, 110, 70];
  const input = () => props.out.input;
  const mat = () => deconvolved();
  const row = () => props.out.cellIds[props.c];
  const cols = createMemo(() => {
    const m = mat();
    if (!m || m.frames !== input().frames) return undefined;
    const v = m.data.subarray(row() * m.frames, (row() + 1) * m.frames);
    const n = v.length;
    let hi = 0;
    for (const x of v) if (Number.isFinite(x) && x > hi) hi = x;
    return Array.from({ length: W }, (_, k) => {
      let mx = 0;
      for (
        let t = Math.floor((k * n) / W);
        t < Math.max(Math.floor((k * n) / W) + 1, Math.floor(((k + 1) * n) / W));
        t++
      )
        if (Number.isFinite(v[t]) && v[t] > mx) mx = v[t];
      return hi > 0 ? mx / hi : 0;
    });
  });
  /** Runs of frames as [start, stop) in pixel columns, for frames where `on(t)` holds. */
  const runs = (on: (t: number) => boolean) => {
    const n = input().frames;
    const out: [number, number][] = [];
    for (let t = 0; t < n;) {
      if (!on(t)) {
        t++;
        continue;
      }
      let u = t;
      while (u < n && on(u)) u++;
      out.push([(t / n) * W, (u / n) * W]);
      t = u;
    }
    return out;
  };
  const bouts = createMemo(() =>
    runs((t) => input().behaviors[props.b * input().frames + t] === 1),
  );
  const gaps = createMemo(() => runs((t) => !input().mask[t]));
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      class="cb-auroc-trace"
      role="img"
      aria-label="Deconvolved events, behavior bars and excluded frames"
    >
      <Show
        when={cols()}
        fallback={
          <text x="4" y="20" font-size="12" fill="currentColor">
            No deconvolved events loaded for this recording.
          </text>
        }
      >
        <For each={cols()!}>
          {(v, k) => (
            <rect x={k()} y={TR - v * (TR - 4)} width="1" height={v * (TR - 4)} fill="#b87400" />
          )}
        </For>
      </Show>
      <For each={gaps()}>
        {([a, z]) => <rect x={a} y="0" width={Math.max(1, z - a)} height={TR} fill="#8884" />}
      </For>
      <For each={bouts()}>
        {([a, z]) => (
          <rect
            x={a}
            y={TR + 8}
            width={Math.max(1.5, z - a)}
            height="12"
            fill={behaviorColor(props.b)}
          />
        )}
      </For>
      <text x="0" y={H - 4} font-size="11" fill="currentColor">
        0 s
      </text>
      <text x={W} y={H - 4} text-anchor="end" font-size="11" fill="currentColor">
        {Math.round(input().frames / input().fs)} s
      </text>
      <text x={W / 2} y={H - 4} text-anchor="middle" font-size="11" fill="currentColor">
        Gray bands: excluded frames · Bar: {props.out.labels[props.b]}
      </text>
    </svg>
  );
}

/** What every view shares: the selected cell and behavior, and the filtered, sorted, paged cell list. */
export interface Ctx {
  out: AurocOutcome;
  b: number;
  c: number;
  /** Cells passing the response filter and search, in the chosen order. */
  list: number[];
  /** Index of the selected cell in `list`, or -1 when it is filtered out. */
  pos: number;
  query: string;
  setQuery: (q: string) => void;
  sort: Sort;
  setSort: (s: Sort) => void;
  page: number;
  setPage: (p: number) => void;
  heatPage: number;
  setHeatPage: (p: number) => void;
  setC: (c: number) => void;
  setPair: (c: number, b: number) => void;
  setBehavior: (b: number) => void;
  step: (d: 1 | -1) => void;
  openInspector: () => void;
}

/** The export menu: the CSV and run metadata the page always exported, plus the framework bundle. */
export function exportGroups(out: AurocOutcome) {
  const csv = () => downloadText('auroc_pairs.csv', aurocCsv(out), 'text/csv');
  const json = () =>
    downloadText('auroc_run.json', JSON.stringify(aurocMetadata(out), null, 2), 'application/json');
  const record = out.record;
  return [
    {
      title: 'Tables',
      items: [
        {
          label: 'CSV and run metadata (both files)',
          note: 'Values and p-values; not affected by plot styling',
          run: () => {
            csv();
            json();
          },
        },
        { label: 'Pair table (CSV)', run: csv },
        { label: 'Run metadata (JSON)', note: 'Settings and automatic choices', run: json },
      ],
    },
    ...(record
      ? [
          {
            title: 'Framework run',
            items: [
              {
                label: 'Bundle (zip)',
                note: 'Settings, pipeline, results and reproduce script',
                unavailable: bridgeReady() ? undefined : 'Needs the Python engine',
                run: async () =>
                  download(
                    `auroc-${record.run_id}.zip`,
                    await bridge.bundle(record.run_id),
                    'application/zip',
                  ),
              },
            ],
          },
        ]
      : []),
  ];
}

/** Engine, run state and whether the results still match the settings, in one compact row. */
function RunState(props: { out: AurocOutcome; onEdit: () => void }): JSX.Element {
  const record = () => props.out.record;
  const isLatest = () => record()?.run_id === latest.auroc?.run_id;
  const older = () => !!record() && !!openedRun('auroc') && !isLatest();
  const changes = createMemo(aurocChanges);
  const status = () => {
    const s = aurocStatus();
    return s.kind === 'running' ? s : undefined;
  };
  /** Edit settings and Run again, or the progress of a run that is under way. */
  const actions = () => (
    <Show when={changes().length}>
      <span class="cb-muted" title={`Changed since the run: ${changes().join(', ')}`}>
        {changes().join(', ')}
      </span>
      <Show
        when={!status()}
        fallback={
          <>
            {status()!.step}
            {aurocProgressText(status()!) && ` (${aurocProgressText(status()!)})`}{' '}
            <button class="btn-secondary btn-small" onClick={cancelAurocRun}>
              Cancel
            </button>
          </>
        }
      >
        <button class="btn-secondary btn-small" onClick={() => props.onEdit()}>
          Edit settings
        </button>
        <button class="btn-primary btn-small" onClick={() => void runAuroc()}>
          Run again
        </button>
      </Show>
    </Show>
  );
  return (
    <Show
      when={record()}
      fallback={
        <div class="cb-rb">
          <div class="cb-rb__row">
            <Pill title={BROWSER_ENGINE_TEXT}>Browser engine</Pill>
            <span class="cb-muted">Made in this browser session; not saved as a run.</span>
            <span class="cb-rb__side">{actions()}</span>
          </div>
        </div>
      }
    >
      {(r) => (
        <Show
          when={!older()}
          fallback={
            <SavedRunBar
              analysis="auroc"
              record={r()}
              onLoadSettings={() => loadAurocSettings(r())}
            />
          }
        >
          <RunBanner record={r()} match={runMatch('auroc')} offline={!frameworkReady()}>
            {actions()}
          </RunBanner>
        </Show>
      )}
    </Show>
  );
}

/** Search and sort for the shared cell list. */
export function ListControls(props: { ctx: Ctx }): JSX.Element {
  return (
    <div class="cb-ar-listctl">
      <input
        class="cb-search"
        type="search"
        inputmode="numeric"
        placeholder="Search cell number"
        aria-label="Search cell number"
        value={props.ctx.query}
        onInput={(e) => props.ctx.setQuery(e.currentTarget.value.replace(/\D/g, ''))}
      />
      <select
        aria-label="Sort cells"
        value={props.ctx.sort}
        onChange={(e) => props.ctx.setSort(e.currentTarget.value as Sort)}
      >
        <option value="strength">Sort: Strongest for this behavior</option>
        <option value="overall">Sort: Strongest in any behavior</option>
        <option value="auroc">Sort: auROC, high to low</option>
        <option value="cell">Sort: Cell number</option>
      </select>
    </div>
  );
}

export const pagesOf = (n: number, size: number) => Math.max(1, Math.ceil(n / size));

function CellBrowser(props: { ctx: Ctx }): JSX.Element {
  const c = () => props.ctx;
  const o = () => c().out;
  const rows = () => c().list.slice(c().page * cellPage(), (c().page + 1) * cellPage());
  let box!: HTMLDivElement;
  onMount(() => {
    const ro = new ResizeObserver(([e]) =>
      setCellPage(Math.max(3, Math.floor((e.contentRect.height - CELL_ROW_PX) / CELL_ROW_PX))),
    );
    ro.observe(box);
    onCleanup(() => ro.disconnect());
  });
  return (
    <div class="cb-ar-browser">
      <ListControls ctx={c()} />
      <div class="cb-ar-listbox" ref={box}>
        <table class="cb-auroc-table cb-auroc-list">
          <thead>
            <tr>
              <th>Cell</th>
              <th>auROC</th>
              <th>Response</th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {(i) => (
                <tr
                  classList={{ 'cb-row--on': i === c().c }}
                  tabindex={i === c().c ? 0 : -1}
                  aria-selected={i === c().c}
                  onClick={() => c().setC(i)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && c().setC(i)}
                >
                  <td>{o().cellIds[i] + 1}</td>
                  <td>{num(aurocOf(o(), i, c().b))}</td>
                  <td>
                    <Resp r={responseAt(o(), i, c().b)} />
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={!c().list.length}>
          <div class="cb-empty">No cells match this filter or search.</div>
        </Show>
      </div>
      <Pager
        page={c().page}
        pages={pagesOf(c().list.length, cellPage())}
        size={cellPage()}
        n={c().list.length}
        onPage={c().setPage}
      />
    </div>
  );
}

/** A tied-pairs share as a whole percent; a dash when it is undefined. */
const tiedText = (t: number) => (Number.isFinite(t) ? `${Math.round(t * 100)}%` : '–');

/** Why a null histogram cannot be drawn. */
const nullMissingText = (out: AurocOutcome) =>
  out.record?.null_not_kept
    ? 'Null draws were not kept for this run.'
    : 'Null draws are not in the copy saved in this browser. Start the Python engine to see them.';

function Inspector(props: { ctx: Ctx }): JSX.Element {
  const c = () => props.ctx;
  const o = () => c().out;
  const [fp, setFp] = createSignal(false);
  const [big, setBig] = createSignal(false);
  const a = () => aurocOf(o(), c().c, c().b);
  const r = () => responseAt(o(), c().c, c().b);
  const draws = createMemo(() => {
    if (!o().nullKept) return [];
    const nb = o().labels.length;
    const v = shiftedValues(o(), c().c);
    return Array.from({ length: o().shifts.length }, (_, i) => v[i * nb + c().b]);
  });
  const info = () => o().info[c().b];
  const cover = () => 100 * (1 - o().settings.alpha);
  const maxStat = () => o().settings.correction === 'max_stat';
  const rank = () => rankedCells(o()).indexOf(c().c) + 1;
  const cellName = () => `Cell ${o().cellIds[c().c] + 1}`;
  const sentence = () => {
    const cell = cellName();
    const against = o().against;
    const beh = against ? o().labels[c().b].split(' vs ')[0] : o().labels[c().b];
    const other = against ?? 'outside it';
    if (r() === 'excited')
      return `${cell} shows significantly higher neural values during ${beh} than ${against ? 'during ' : ''}${other}.`;
    if (r() === 'inhibited')
      return `${cell} shows significantly lower neural values during ${beh} than ${against ? 'during ' : ''}${other}.`;
    if (r() === 'not significant')
      return `${cell} does not differ significantly between ${beh} and ${against ?? 'the rest of the included frames'}.`;
    return o().cellsMissing.includes(c().c)
      ? `${cell} was not evaluated: it has a missing neural value among the included frames.`
      : `${cell} was not evaluated for ${o().labels[c().b]}: a group has less than 1 s of included frames.`;
  };
  const hist = (w?: number, h?: number) => (
    <Show when={o().nullKept} fallback={<p class="cb-muted">{nullMissingText(o())}</p>}>
      <ShiftHistogram draws={draws()} observed={a()} alpha={o().settings.alpha} w={w} h={h} />
    </Show>
  );
  const histCaption = () => (
    <Show when={o().nullKept}>
      Gray bars: {o().shifts.length.toLocaleString()} time-shifted copies of this cell, this
      behavior only. Dashed band: central {Math.round(cover())}% of this cell's null (unadjusted).{' '}
      {maxStat()
        ? 'Significance comes from the adjusted p across behaviors, not from this band.'
        : 'Significance uses the unadjusted p, which no correction changes.'}
    </Show>
  );
  return (
    <div class="cb-ar-insp">
      <CellBrowser ctx={c()} />
      <div class="cb-ar-detail">
        <div class="cb-ar-dhead">
          <h3>
            {cellName()} · {o().labels[c().b]}
          </h3>
          <div class="cb-controls">
            <button
              class="btn-secondary btn-small"
              aria-haspopup="dialog"
              onClick={() => setFp(true)}
            >
              Footprint and trace ↗
            </button>
            <button
              class="btn-secondary btn-small"
              aria-label="Previous cell"
              onClick={() => c().step(-1)}
            >
              Prev
            </button>
            <span class="cb-muted">
              {c().pos >= 0 ? c().pos + 1 : '–'} of {c().list.length}
            </span>
            <button
              class="btn-secondary btn-small"
              aria-label="Next cell"
              onClick={() => c().step(1)}
            >
              Next
            </button>
          </div>
        </div>
        <Show when={c().pos < 0}>
          <p class="cb-muted">This cell is hidden by the current filter or search.</p>
        </Show>
        <div class="cb-ar-stats">
          <div>
            <div class="cb-muted">
              auROC
              <InfoTip label="About auROC">
                The chance that a randomly chosen included frame during the behavior has a higher
                neural value than a randomly chosen reference frame (ties count half). 0.5 means no
                tendency; above 0.5 is higher during the behavior, below is lower.
              </InfoTip>
            </div>
            <strong class="cb-auroc-big">{num(a())}</strong>
          </div>
          <div>
            <div class="cb-muted">
              {maxStat() ? 'Adjusted p' : 'Uncorrected p'}
              <InfoTip label="About the p-value">
                Two-sided p-value from time-shifted copies of this cell’s neural data.{' '}
                {maxStat()
                  ? 'The adjusted value accounts for testing every selected behavior in this cell (max-stat), not for testing many cells.'
                  : 'No correction was applied: this is the uncorrected p-value.'}{' '}
                Significant when below α = {o().settings.alpha}.
              </InfoTip>
            </div>
            <strong class="cb-auroc-big">{num(pAdjOf(o(), c().c, c().b))}</strong>{' '}
            <span class="cb-muted">raw p {num(pRawOf(o(), c().c, c().b))}</span>
          </div>
          <div>
            <div class="cb-muted">
              Response
              <InfoTip label="About the response labels">{RESPONSE_NOTE}</InfoTip>
            </div>
            <Resp r={r()} />
          </div>
          <Show when={tiedOf(o(), c().c, c().b) !== undefined}>
            <div>
              <div class="cb-muted">
                Tied pairs
                <InfoTip label="About tied pairs">{TIED_PAIRS_NOTE}</InfoTip>
              </div>
              <span>
                {tiedText(tiedOf(o(), c().c, c().b)!)}{' '}
                <span class="cb-muted">(in this behavior vs {o().against ?? 'the reference'})</span>
              </span>
            </div>
          </Show>
          <p class="cb-ar-sentence">
            {sentence()}{' '}
            <Show when={rank()}>
              <span class="cb-muted">
                {strength(o(), c().c) >= 0
                  ? `Rank ${rank()} of ${o().cellIds.length} by strongest association.`
                  : ''}
              </span>
            </Show>{' '}
            <span class="cb-muted">
              {info().during.toLocaleString()} behavior / {info().outside.toLocaleString()}{' '}
              {o().against ? `${o().against} ` : ''}reference frames.
            </span>
          </p>
        </div>
        <div class="cb-ar-plots">
          <section class="cb-ar-plot cb-ar-plot--hist">
            <div class="cb-ar-plot__head">
              <h4>auROC vs time-shifted data</h4>
              <EditPlotButton spec={() => aurocNullSpec(o(), c().c, c().b)} />
              <HowTo title="Observed auROC versus time-shifted data">
                <p>
                  The x axis is auROC. Gray bars count how many of the shifted copies of this cell’s
                  neural data gave each auROC value; the orange line is the observed auROC. The
                  dashed band is the central {Math.round(cover())}% of this cell's null
                  (unadjusted).
                </p>
                <p>
                  This plot shows the unadjusted distribution for this behavior alone. With max-stat
                  correction, the adjusted p-value instead compares the observed value with the most
                  extreme shifted value across all selected behaviors within the cell, so an
                  observed line outside the dashed band can still be not significant. Significance
                  comes from the adjusted p across behaviors, not from this band.
                </p>
                <p>
                  An observed line far from the gray bars means the cell’s relation to the behavior
                  is unlikely to be explained by its own slow signal changes alone.{' '}
                  {o().settings.nShuffles.toLocaleString()} shuffles, minimum shift {o().minShiftS}{' '}
                  s.
                </p>
              </HowTo>
              <button
                type="button"
                class="cb-ib"
                aria-label="Expand time-shift plot"
                title="Expand plot"
                disabled={!Number.isFinite(a())}
                onClick={() => setBig(true)}
              >
                Expand
              </button>
            </div>
            <Show
              when={Number.isFinite(a())}
              fallback={
                <p class="cb-muted">
                  No observed auROC for this pair, so there is nothing to compare with the shifted
                  data.
                </p>
              }
            >
              <Fit>{(w, h) => hist(w, h)}</Fit>
              <div class="cb-muted cb-ar-caption">{histCaption()}</div>
            </Show>
          </section>
          <section class="cb-ar-plot cb-ar-plot--across">
            <div class="cb-ar-plot__head">
              <h4>This cell across behaviors</h4>
              <HowTo title="This cell across behaviors">
                <p>
                  Each row is one behavior. The dot shows auROC on a scale from 0 to 1; the line
                  starts at 0.5, which means no tendency. Right of 0.5 is higher neural values
                  during the behavior, left is lower. Filled orange or purple dots are significant
                  after correction (higher, lower); open gray dots are not significant. Dots only:
                  no interval is computed for auROC.
                </p>
                <p>
                  The table gives the same values with the adjusted p-value and response. Behaviors
                  are listed a page at a time.
                </p>
                {RESPONSE_NOTE}
              </HowTo>
            </div>
            <Paged items={o().labels.map((_, b) => b)} size={6}>
              {(rows) => (
                <>
                  <Fit height={rows.length * 24 + 26}>
                    {(w) => <Lollipops out={o()} c={c().c} rows={rows} w={w} />}
                  </Fit>
                  <table class="cb-auroc-table cb-ar-across">
                    <thead>
                      <tr>
                        <th>Behavior</th>
                        <th>auROC</th>
                        <th>Adj. p</th>
                        <th>Response</th>
                        <Show when={o().result.tiedPairs}>
                          <th>Tied pairs</th>
                        </Show>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={rows}>
                        {(b) => (
                          <tr classList={{ 'cb-row--on': b === c().b }}>
                            <td>{o().labels[b]}</td>
                            <td>{num(aurocOf(o(), c().c, b))}</td>
                            <td>{num(pAdjOf(o(), c().c, b))}</td>
                            <td>
                              <Resp r={responseAt(o(), c().c, b)} />
                            </td>
                            <Show when={o().result.tiedPairs}>
                              <td>{tiedText(tiedOf(o(), c().c, b) ?? NaN)}</td>
                            </Show>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </>
              )}
            </Paged>
            <details class="cb-ar-neural">
              <summary>Footprint and deconvolved events</summary>
              <Show
                when={footprints() && deconvolved()}
                fallback={
                  <p class="cb-muted">
                    No footprints or deconvolved events are loaded, so there is nothing to draw for
                    this cell.
                  </p>
                }
              >
                <div class="cb-fpstrip__open">
                  <Footprint cellRow={o().cellIds[c().c]} width={110} />
                  <div class="cb-fpstrip__main">
                    <EventTrace out={o()} c={c().c} b={c().b} />
                  </div>
                </div>
                <p class="cb-muted">
                  Deconvolved events over the recording (the signal auROC reads), with the selected
                  behavior marked under the trace.
                </p>
              </Show>
            </details>
          </section>
        </div>
      </div>
      <Show when={fp()}>
        <Modal
          title={`Footprint and trace · ${cellName()} · ${o().labels[c().b]}`}
          onClose={() => setFp(false)}
        >
          <div class="cb-fpstrip__open">
            <Footprint cellRow={o().cellIds[c().c]} width={160} />
            <div class="cb-fpstrip__main">
              <EventTrace out={o()} c={c().c} b={c().b} />
            </div>
          </div>
          <p class="cb-muted">
            Deconvolved events, behavior bars and excluded frames. The footprint is the cell’s
            spatial shape in the field of view. The trace shows its deconvolved events over the
            recording. The bar under it marks the selected behavior; gray bands mark frames excluded
            in Preprocess.
          </p>
        </Modal>
      </Show>
      <Show when={big()}>
        <Modal
          title={`Observed auROC vs time-shifted data · ${cellName()} · ${o().labels[c().b]}`}
          size="wide"
          onClose={() => setBig(false)}
        >
          {hist()}
          <div class="cb-muted">{histCaption()}</div>
        </Modal>
      </Show>
    </div>
  );
}

/** What a run used and chose. Read only: changes go through Edit settings and a new run. */
function RunDetails(props: { out: AurocOutcome; onClose: () => void }): JSX.Element {
  const o = () => props.out;
  const KV = (p: { k: string; v: JSX.Element }) => (
    <div class="cb-kv">
      <span>{p.k}</span>
      <span>{p.v}</span>
    </div>
  );
  const kept = () => o().input.mask.reduce((a, b) => a + b, 0);
  const m = () => o().matched;
  return (
    <Modal title="Run details" onClose={props.onClose}>
      <p class="cb-muted">Settings and automatic choices. Use Edit settings to change them.</p>
      <div class="cb-ar-cols">
        <section>
          <h4>Engine</h4>
          <KV k="Engine" v={engineText(o().engine)} />
          <Show when={o().record}>
            {(r) => (
              <details>
                <summary>Framework run record</summary>
                <RunDetailsBody record={r()} />
              </details>
            )}
          </Show>
        </section>
        <section>
          <h4>Inputs</h4>
          <KV
            k="Neural signal"
            v={`Deconvolved events, Gaussian smoothing σ = ${o().prep.eventSigmaS} s`}
          />
          <KV k="Cells analyzed" v={o().cellIds.length.toLocaleString()} />
          <KV k="Frames in recording" v={o().input.frames.toLocaleString()} />
          <KV k="Sampling rate" v={`${num(o().input.fs, 2)} Hz`} />
        </section>
        <section>
          <h4>Preprocessing</h4>
          <KV
            k="Included frames"
            v={`${kept().toLocaleString()} of ${o().input.frames.toLocaleString()}`}
          />
          <KV
            k="Minimum speed (auROC)"
            v={
              o().excluded.minSpeed !== undefined
                ? `${o().excluded.minSpeed} cm/s`
                : 'No speed filter'
            }
          />
          <KV
            k="Excluded: missing speed"
            v={
              o().excluded.minSpeed !== undefined ? o().excluded.missingSpeed.toLocaleString() : '—'
            }
          />
          <KV
            k="Excluded: below minimum speed"
            v={o().excluded.minSpeed !== undefined ? o().excluded.slow.toLocaleString() : '—'}
          />
          <button class="cb-link" onClick={() => openPrepPopup('position-prep')}>
            Edit frame selection in Position, Preprocess
          </button>
        </section>
        <section>
          <h4>Comparison</h4>
          <KV k="Reference group" v={o().against ?? 'All other included frames'} />
          <Show when={guardText(o().prep.eventSigmaS)}>
            {(g) => <p class="cb-muted">Guard: {g()}</p>}
          </Show>
          <For each={o().info}>
            {(i) => (
              <KV
                k={i.label}
                v={`${i.during.toLocaleString()} during / ${i.outside.toLocaleString()} outside`}
              />
            )}
          </For>
        </section>
        <section>
          <h4>Statistical settings</h4>
          <KV
            k="Method"
            v={o().settings.method === 'speed' ? 'Speed-matched circular shift' : 'Circular shift'}
          />
          <KV
            k="Minimum shift"
            v={`${o().minShiftS} s${o().timescale ? ' (auto)' : ' (manual)'}`}
          />
          <KV k="Shuffles" v={o().settings.nShuffles.toLocaleString()} />
          <KV k="Unique shifts" v={o().uniqueShifts.toLocaleString()} />
          <KV k="Random seed" v={o().settings.seed} />
          <KV
            k="Significance level"
            v={`α = ${o().settings.alpha} (two-sided, ${o().settings.correction === 'max_stat' ? 'adjusted' : 'uncorrected'} p)`}
          />
          <Show when={o().uniqueShifts < o().settings.nShuffles}>
            <p class="cb-muted">
              Only {o().uniqueShifts.toLocaleString()} unique shifts met the criteria; accepted
              shifts were reused to generate {o().settings.nShuffles.toLocaleString()} shuffled
              samples. Repeated shifts limit the diversity of the reference distribution.
            </p>
          </Show>
        </section>
        <section>
          <h4>Correction</h4>
          <KV k="Correction" v={o().settings.correction === 'max_stat' ? 'Max-stat' : 'None'} />
          <KV
            k="Scope"
            v={
              o().settings.correction === 'max_stat'
                ? `Across the ${o().labels.length} selected behaviors within each cell, not across cells`
                : 'No correction for multiple comparisons'
            }
          />
        </section>
        <Show when={m()}>
          {(d) => (
            <section>
              <h4>Speed matching</h4>
              <KV
                k="Balance measure"
                v={o().settings.match.statistic === 'ks' ? 'KS distance' : 'Difference in means'}
              />
              <KV k="Tolerance" v={o().settings.match.tolerance} />
              <KV k="Candidates per shift" v={o().settings.match.maxTries} />
              <KV k="Candidates examined" v={d().candidates.toLocaleString()} />
              <KV k="Acceptance rate" v={pct(d().unique, d().candidates)} />
              <KV k="Unique accepted shifts" v={d().unique.toLocaleString()} />
              <KV k="Largest balance statistic accepted" v={num(d().balanceMax)} />
              <KV k="Mean worst-behavior statistic" v={num(d().balanceMean)} />
              <p class="cb-muted">
                KS distance, tolerance 0.10 and 20 candidates per shift are framework starting
                settings, not validated standards.
              </p>
            </section>
          )}
        </Show>
        <section>
          <h4>Not evaluated</h4>
          <KV
            k="Cells with missing neural values"
            v={
              o().cellsMissing.length
                ? o()
                    .cellsMissing.map((c) => o().cellIds[c] + 1)
                    .join(', ')
                : 'None'
            }
          />
          <KV
            k="Behaviors with less than 1 s of included frames"
            v={summarize(o()).tooFewFrames.join(', ') || 'None'}
          />
        </section>
        <Show when={o().timescale}>
          {(t) => (
            <section>
              <h4>Calculation details</h4>
              <div class="cb-muted">
                <p>
                  Neural data decorrelates in {num(t().tauNeuralS, 2)} s (median over cells) and
                  behavior in {num(t().tauBehaviorS, 2)} s. {t().note}.
                </p>
                <p>
                  {o().engine === 'framework'
                    ? 'The shifted values for a cell are the draws the run saved, so they are the draws the p-values came from.'
                    : 'The shifted values for a cell are recomputed from the stored shifts, seed, frame selection and neural data, so they are the draws the p-values came from.'}
                </p>
              </div>
            </section>
          )}
        </Show>
      </div>
      <button
        class="btn-secondary"
        onClick={() =>
          downloadText(
            'auroc_run.json',
            JSON.stringify(aurocMetadata(o()), null, 2),
            'application/json',
          )
        }
      >
        Export run metadata
      </button>
    </Modal>
  );
}

export function AurocResults(props: { out: AurocOutcome; onEdit: () => void }): JSX.Element {
  const o = () => props.out;
  // Selection, filters and pages live here, so no overlay or view loses them when it opens or closes.
  const [view, setView] = createSignal<View>('inspector');
  // A plot chosen in the Results Explorer opens this view.
  createEffect(() => {
    const v = takePlotRequest(
      'auroc',
      VIEWS.map(([id]) => id),
    );
    if (v) setView(v as View);
  });
  const [details, setDetails] = createSignal(false);
  const [b, setB] = createSignal(0);
  const [c, setC] = createSignal(rankedCells(props.out)[0] ?? 0);
  const [filter, setFilter] = createSignal<Filter>('all');
  const [query, setQuery] = createSignal('');
  const [sort, setSort] = createSignal<Sort>('strength');
  const [page, setPage] = createSignal(0);
  const [heatPage, setHeatPage] = createSignal(0);

  const ranked = createMemo(() => rankedCells(o()));
  const counts = createMemo(() => {
    const n = { all: o().cellIds.length } as Record<Filter, number>;
    for (const r of RESPONSES) n[r] = 0;
    for (let i = 0; i < o().cellIds.length; i++) n[responseAt(o(), i, b())]++;
    return n;
  });
  const list = createMemo(() => {
    let l = ranked().filter((i) => filter() === 'all' || responseAt(o(), i, b()) === filter());
    const q = query().trim();
    if (q) l = l.filter((i) => String(o().cellIds[i] + 1).startsWith(q));
    const a = (i: number) => aurocOf(o(), i, b());
    if (sort() === 'strength')
      l = [...l].sort((x, y) => (Math.abs(a(y) - 0.5) || -1) - (Math.abs(a(x) - 0.5) || -1));
    if (sort() === 'cell') l = [...l].sort((x, y) => x - y);
    if (sort() === 'auroc') l = [...l].sort((x, y) => (a(y) || -1) - (a(x) || -1));
    return l;
  });
  const pos = () => list().indexOf(c());
  // A new selection, filter or sort turns each list to the selected cell's page, or keeps it in range.
  createEffect(
    on([list, c, cellPage], () => {
      const p = pos();
      const n = list().length;
      setPage(p >= 0 ? Math.floor(p / cellPage()) : (v) => Math.min(v, pagesOf(n, cellPage()) - 1));
      setHeatPage(
        p >= 0 ? Math.floor(p / heatRows()) : (v) => Math.min(v, pagesOf(n, heatRows()) - 1),
      );
    }),
  );
  const step = (d: 1 | -1) => {
    const l = list();
    if (!l.length) return;
    const p = pos();
    setC(l[p < 0 ? (d > 0 ? 0 : l.length - 1) : Math.min(l.length - 1, Math.max(0, p + d))]);
  };

  const ctx: Ctx = {
    get out() {
      return props.out;
    },
    get b() {
      return b();
    },
    get c() {
      return c();
    },
    get list() {
      return list();
    },
    get pos() {
      return pos();
    },
    get query() {
      return query();
    },
    setQuery,
    get sort() {
      return sort();
    },
    setSort,
    get page() {
      return page();
    },
    setPage,
    get heatPage() {
      return heatPage();
    },
    setHeatPage,
    setC,
    setPair: (cell, beh) => {
      setC(cell);
      setB(beh);
    },
    setBehavior: setB,
    step,
    openInspector: () => setView('inspector'),
  };

  let root!: HTMLDivElement;
  onMount(() => onCleanup(fitToWindow(root)));
  const cellView = () => view() !== 'summary';
  return (
    <div class="cb-results cb-ar" ref={root}>
      <Header out={props.out} b={b()} onEdit={props.onEdit} onDetails={() => setDetails(true)} />
      <RunState out={props.out} onEdit={props.onEdit} />
      <div class="cb-ar-tool">
        <div class="cb-seg" role="group" aria-label="Results view">
          <For each={VIEWS}>
            {([id, label]) => (
              <button
                classList={{ 'cb-seg__on': view() === id }}
                aria-pressed={view() === id}
                onClick={() => setView(id)}
              >
                {label}
              </button>
            )}
          </For>
        </div>
        <label class="cb-sortpick">
          Behavior
          <select
            aria-label="Behavior"
            value={b()}
            title="Sets the Higher, Lower and Not significant cards, the list, the inspector and the histogram"
            onChange={(e) => setB(+e.currentTarget.value)}
          >
            <For each={o().labels}>{(l, i) => <option value={i()}>{l}</option>}</For>
          </select>
        </label>
        <label class="cb-sortpick">
          Response
          <select
            aria-label="Filter cells by response"
            value={filter()}
            disabled={!cellView()}
            title={cellView() ? undefined : 'Not used in the population summary'}
            onChange={(e) => setFilter(e.currentTarget.value as Filter)}
          >
            <For each={['all', ...RESPONSES] as Filter[]}>
              {(f) => (
                <option value={f}>
                  {f === 'all' ? 'All' : RESPONSE_LABEL[f]} ({counts()[f]})
                </option>
              )}
            </For>
          </select>
        </label>
      </div>
      <div class="cb-ar-view">
        <Show when={view() === 'inspector'}>
          <Inspector ctx={ctx} />
        </Show>
        <Show when={view() === 'heatmap'}>
          <Heatmap ctx={ctx} />
        </Show>
        <Show when={view() === 'summary'}>
          <BehaviorSummary ctx={ctx} />
        </Show>
      </div>
      <Show when={details()}>
        <RunDetails out={props.out} onClose={() => setDetails(false)} />
      </Show>
    </div>
  );
}
