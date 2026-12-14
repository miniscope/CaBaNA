"""False-positive rate of auROC on time bins (``rebin_time`` with ``drop_mixed``).

Summing events into bins, and dropping bins that straddle a bout's edge, must not break the
circular-shift null: cells whose activity ignores the behavior should be called significant at
about the nominal rate, on frames and on bins alike. Bursty cells matter most, because their
autocorrelation is what binning could hide from a null that shifts whole bins.
"""

from __future__ import annotations

import numpy as np
import pytest

from cabana import AnalysisSpec, Pipeline, RebinTime, Session, ShuffleConfig, StateSpace, build

FS = 20.0
DURATION_S = 600.0
N_CELLS = 200


def _bouts(rng: np.random.Generator, n: int) -> np.ndarray:
    """Bouts of about 3 s separated by gaps of about 8 s, both exponential."""
    on = np.zeros(n, bool)
    t = int(rng.exponential(8 * FS))
    while t < n:
        length = max(int(0.5 * FS), int(rng.exponential(3 * FS)))
        on[t : t + length] = True
        t += length + max(1, int(rng.exponential(8 * FS)))
    return on


def _events(rng: np.random.Generator, n: int, kind: str) -> np.ndarray:
    """Sparse non-negative event amplitudes, independent of the behavior."""
    if kind == "poisson":
        rate = np.full((N_CELLS, n), 0.02)
    else:  # bursty: a two-state process with ~0.5 s bursts about every 5 s
        burst = np.zeros((N_CELLS, n), bool)
        on = rng.random(N_CELLS) < 0.1
        for t in range(n):
            flip = rng.random(N_CELLS) < np.where(on, 0.1, 0.01)
            on ^= flip
            burst[:, t] = on
        rate = np.where(burst, 0.6, 0.003)
    counts = rng.poisson(rate)
    return counts * rng.gamma(2.0, 0.5, size=counts.shape)


def _fpr(kind: str, bin_s: float | None, mixed: str = "space") -> float:
    rng = np.random.default_rng({"poisson": 3, "bursty": 7}[kind])
    n = int(DURATION_S * FS)
    states = StateSpace(
        name="b",
        onehot=_bouts(rng, n)[:, None],
        state_names=["social"],
        kind="categorical",
        exclusive=False,
    )
    session = Session(
        activity=_events(rng, n, kind),
        t=np.arange(n) / FS,
        fs=FS,
        cell_ids=[str(i) for i in range(N_CELLS)],
        states={"b": states},
    )
    preprocess = (
        []
        if bin_s is None
        else [
            RebinTime(
                bin_s=bin_s,
                activity_method="sum",
                min_fraction=1.0,
                drop_mixed=["b"],
                mixed=mixed,
            )
        ]
    )
    shuffle = ShuffleConfig(
        n_shuffles=200, null={"name": "circular_shift", "min_shift_s": 10.0}, seed=1, alpha=0.05
    )
    per_state = mixed == "state" and bin_s is not None
    metric = build("metric", {"name": "auroc", "per_state_masks": per_state})
    spec = AnalysisSpec(metric=metric, states="b", shuffle=shuffle)
    result = Pipeline(preprocess=preprocess, analyses=[spec]).run(session)[1].results[0]
    return float(result.shuffle.significant[:, 0].mean())


@pytest.mark.parametrize("kind", ["poisson", "bursty"])
@pytest.mark.parametrize("bin_s", [None, 0.5, 1.0], ids=["frames", "0.5s", "1s"])
@pytest.mark.parametrize("mixed", ["space", "state"])
def test_auroc_false_positive_rate_on_bins(kind: str, bin_s: float | None, mixed: str) -> None:
    # 200 cells at alpha 0.05: the upper bound is tests/test_nulls.py's (about +3 SD). The lower
    # bound is looser, since a slightly conservative test is not the failure this guards against.
    fpr = _fpr(kind, bin_s, mixed)
    assert 0.01 <= fpr <= 0.09, fpr
