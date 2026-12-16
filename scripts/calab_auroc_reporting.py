"""auROC reporting case for the CaLab fixture (see ``export_calab_fixture.py``).

Kept apart from the exporter, which is over 500 lines.  Takes one case of
``auroc_state_mask_cases`` (its values, null draws under fixed shifts and tied pairs) and
adds the corrected magnitude as ``MetricResult.corrected_magnitude`` computes it, with the
null mean and SD (``ddof=1``) it uses.
"""

from __future__ import annotations

import numpy as np

from cabana._results import MetricResult, ShuffleResult


def _arr(rows: list) -> np.ndarray:
    return np.array([[np.nan if v is None else v for v in r] for r in rows], float)


def corrected_magnitude_case(case: dict) -> dict:
    """``case`` is one entry of ``auroc_state_mask_cases()["cases"]`` (or its list)."""
    auc = _arr(case["auroc"]).T  # (cells, comparisons)
    null = np.stack([_arr(c) for c in case["null"]], axis=-1)  # (shifts, cells, comparisons)
    tied = _arr(case["tied_pairs"]).T
    with np.errstate(invalid="ignore"):
        mean, sd = np.nanmean(null, axis=0), np.nanstd(null, axis=0, ddof=1)
    sh = ShuffleResult(
        observed=auc, null=null, shifts=None, p_value=np.full(auc.shape, np.nan),
        null_lo=mean, null_hi=mean, significant=np.zeros(auc.shape, bool), alpha=0.05,
        tail="two", n_shuffles=null.shape[0], null_mean=mean, null_std=sd,
    )  # fmt: skip
    r = MetricResult(metric="auroc", target="x", level="cell", values=auc, shuffle=sh,
                     extras={"tied_pairs": tied})  # fmt: skip
    return {
        "from_case": case["name"],
        "null_mean": [list(map(float, c)) for c in mean.T],
        "null_sd": [list(map(float, c)) for c in sd.T],
        "corrected_magnitude": [
            [None if not np.isfinite(v) else float(v) for v in c] for c in r.corrected_magnitude.T
        ],
    }
