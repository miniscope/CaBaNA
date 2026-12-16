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


def still_reference_case() -> dict:
    """auROC with still frames as reference (``state_masks(reference_max_speed=...)``).

    Seeded sparse events at 10 Hz; behavior A happens while the animal is slow.  Cell 0
    follows speed, cell 1 responds to A.  Gives the speed, the mask and auROC with and
    without the speed cut.
    """
    from cabana import Session, StateSpace, build
    from cabana._metrics._auroc import AUROC

    rng = np.random.default_rng(41)
    n, fs, cut = 600, 10.0, 20.0
    a = np.zeros(n, bool)
    for s in rng.choice(n - 30, 12, replace=False):
        a[s : s + 20] = True
    speed = np.where(a, 3.0, rng.gamma(2.0, 20.0, n)).round(1)
    act = rng.poisson(0.1, (2, n)).astype(float)
    act[0] += rng.poisson(speed / 50)
    act[1] += rng.poisson(0.6, n) * a
    sp = StateSpace(name="x", onehot=a[:, None], state_names=["A"], kind="bouts", exclusive=False)
    base = Session(activity=act, t=np.arange(n) / fs, fs=fs, cell_ids=["0", "1"],
                   states={"x": sp}).with_signal("speed", speed)  # fmt: skip
    out = {"fs_hz": fs, "reference_max_speed": cut, "a": a.astype(int).tolist(),
           "speed": speed.tolist(), "activity": act.tolist()}  # fmt: skip
    for key, step in [("all", {}), ("still", {"reference_max_speed": cut})]:
        s = build("preprocess", {"name": "state_masks", "states": "x", **step}).apply(base)
        m = AUROC(per_state_masks=True)
        m.configure(s, "x")
        auc = m.compute(s.activity, s.states["x"], np.ones(n, bool), fs)[:, 0]
        out[key] = {"mask": s.masks["x:A"].astype(int).tolist(), "auroc": auc.tolist()}
    return out
