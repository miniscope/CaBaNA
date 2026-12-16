"""Per-state comparison masks for AUROC: the state_masks step, rebin_time(mixed="state"),
AUROC(per_state_masks=True) and the tied_pairs extra."""

from __future__ import annotations

import numpy as np
import pytest

from cabana import AnalysisSpec, Pipeline, RebinTime, Session, ShuffleConfig, StateSpace, build
from cabana._metrics._auroc import AUROC

FS = 10.0


def _space(name: str, cols: list[np.ndarray], names: list[str]) -> StateSpace:
    return StateSpace(
        name=name,
        onehot=np.stack(cols, axis=1),
        state_names=names,
        kind="bouts",
        exclusive=False,
    )


def _session(act: np.ndarray, **states: StateSpace) -> Session:
    n = act.shape[1]
    return Session(
        activity=act,
        t=np.arange(n) / FS,
        fs=FS,
        cell_ids=[str(i) for i in range(act.shape[0])],
        states=dict(states),
    )


def _on(n: int, *runs: tuple[int, int]) -> np.ndarray:
    on = np.zeros(n, bool)
    for a, b in runs:
        on[a:b] = True
    return on


# ------------------------------------------------------------------ state_masks


def test_guard_leaves_out_frames_near_the_state_own_edges_only() -> None:
    n = 40
    a, b = _on(n, (10, 20)), _on(n, (25, 30))
    s = _session(np.zeros((1, n)), x=_space("x", [a, b], ["A", "B"]))
    out = build("preprocess", {"name": "state_masks", "states": "x", "guard_s": 0.2}).apply(s)
    ma, mb = out.masks["x:A"], out.masks["x:B"]
    # 2 frames on each side of A's onset (10) and offset (20) are left out
    assert np.flatnonzero(~ma).tolist() == [8, 9, 10, 11, 18, 19, 20, 21]
    assert np.flatnonzero(~mb).tolist() == [23, 24, 25, 26, 28, 29, 30, 31]


def test_reference_keeps_frames_in_exactly_one_of_state_and_reference() -> None:
    n = 20
    a, b = _on(n, (2, 8)), _on(n, (6, 12))
    s = _session(np.zeros((1, n)), x=_space("x", [a], ["A"]), ref=_space("ref", [b], ["B"]))
    out = build("preprocess", {"name": "state_masks", "states": "x", "reference": "ref"}).apply(s)
    assert np.flatnonzero(out.masks["x:A"]).tolist() == [2, 3, 4, 5, 8, 9, 10, 11]


def test_reference_max_speed_keeps_slow_reference_frames_only() -> None:
    """In-state frames stay whatever the speed; reference frames need speed below the cut."""
    n = 12
    a = _on(n, (2, 5))
    speed = np.array([0, 50, 50, 0, 50, 0, 50, np.nan, 0, 0, 50, 10], float)
    s = _session(np.zeros((1, n)), x=_space("x", [a], ["A"])).with_signal("speed", speed)
    step = {"name": "state_masks", "states": "x", "reference_max_speed": 20.0}
    out = build("preprocess", step).apply(s)
    assert np.flatnonzero(out.masks["x:A"]).tolist() == [0, 2, 3, 4, 5, 8, 9, 11]
    with pytest.raises(KeyError, match="signal 'v' missing"):
        build("preprocess", {**step, "speed_signal": "v"}).apply(s)


def test_state_masks_and_existing_mask() -> None:
    n = 20
    s = _session(np.zeros((1, n)), x=_space("x", [_on(n, (5, 10))], ["A"]))
    s = s.with_mask("x:A", _on(n, (0, 15)))
    out = build("preprocess", {"name": "state_masks", "states": "x", "guard_s": 0.1}).apply(s)
    assert np.flatnonzero(out.masks["x:A"]).tolist() == [0, 1, 2, 3, 6, 7, 8, 11, 12, 13, 14]


# ---------------------------------------------------------- rebin mixed="state"


def test_rebin_mixed_state_drops_a_bin_only_for_the_state_it_straddles() -> None:
    n = 40  # 5-frame bins at 10 Hz
    a, b = _on(n, (3, 10)), _on(n, (10, 15))  # A straddles bin 0; B fills bin 2 exactly
    s = _session(np.ones((1, n)), x=_space("x", [a, b], ["A", "B"]))
    out = RebinTime(bin_s=0.5, min_fraction=1.0, drop_mixed=["x"], mixed="state").apply(s)
    assert out.masks["x:A"][:4].tolist() == [False, True, True, True]
    assert out.masks["x:B"][:4].tolist() == [True, True, True, True]
    assert out.states["x"].support is None
    assert out.meta["rebin"]["mixed_bins_dropped"] == {"x:A": 1, "x:B": 0}
    assert "mixed" not in RebinTime(bin_s=0.5).to_dict()
    assert RebinTime(bin_s=0.5, mixed="state").to_dict()["mixed"] == "state"


# ------------------------------------------------------- AUROC(per_state_masks)


def _random_problem(seed: int = 0):
    rng = np.random.default_rng(seed)
    n = 600
    a = _on(n, *[(t, t + 20) for t in range(15, n, 90)])
    b = _on(n, *[(t, t + 25) for t in range(50, n, 110)])
    act = rng.poisson(0.4, (6, n)).astype(float)
    act[0] += 2 * a
    sp = _space("x", [a, b], ["A", "B"])
    masks = np.stack([rng.random(n) > 0.2, rng.random(n) > 0.3], axis=1)
    return act, sp, masks


def test_per_state_masks_equal_one_state_at_a_time() -> None:
    act, sp, masks = _random_problem()
    mask = np.ones(act.shape[1], bool)
    mask[100:130] = False
    shifts = np.array([0, 37, 250, 401])
    metric = AUROC(per_state_masks=True)
    metric._state_masks = masks
    got = metric.compute(act, sp, mask, FS)
    got_shift = metric.compute_shifted(act, sp, mask, FS, shifts)
    extras = metric.extras(act, sp, mask, FS)
    for s in range(2):
        one = StateSpace(
            name="one", onehot=sp.onehot[:, [s]], state_names=["s"], kind="bouts", exclusive=False
        )
        plain = AUROC()
        ms = mask & masks[:, s]
        np.testing.assert_allclose(got[:, s], plain.compute(act, one, ms, FS)[:, 0])
        np.testing.assert_allclose(
            got_shift[:, :, s], plain.compute_shifted(act, one, ms, FS, shifts)[:, :, 0]
        )
        assert extras["n_in_state"][s] == int((sp.onehot[:, s] & ms).sum())
    assert np.allclose(got_shift[0], got, equal_nan=True)  # shift 0 is the observed value


def test_per_state_masks_through_the_pipeline_and_missing_masks() -> None:
    act, sp, masks = _random_problem(1)
    s = _session(act, x=sp)
    shuffle = ShuffleConfig(n_shuffles=20, min_shift_s=5.0, seed=0)
    spec = AnalysisSpec(metric=AUROC(per_state_masks=True), states="x", shuffle=shuffle)
    with pytest.raises(KeyError, match="state_masks"):
        Pipeline(analyses=[spec]).run(s)
    step = build("preprocess", {"name": "state_masks", "states": "x", "guard_s": 0.3})
    out, res = Pipeline(preprocess=[step], analyses=[spec]).run(s)
    r = res.results[0]
    assert r.shuffle.null.shape == (20, 6, 2)
    m = AUROC(per_state_masks=True)
    m.configure(out, "x")
    np.testing.assert_allclose(r.values, m.compute(out.activity, sp, np.ones(out.n_time, bool), FS))
    assert "per_state_masks" not in AUROC().to_dict()


def test_tied_pairs_counts_equal_in_and_out_values() -> None:
    act = np.array([[0.0, 0.0, 1.0, 0.0, 0.0, 2.0]])
    sp = _space("x", [np.array([1, 1, 1, 0, 0, 0], bool)], ["A"])
    ex = AUROC(min_frames=1).extras(act, sp, np.ones(6, bool), FS)
    # in: 0, 0, 1; out: 0, 0, 2 -> 4 of 9 pairs are tied zeros
    assert ex["tied_pairs"][0, 0] == pytest.approx(4 / 9)


# ------------------------------------------------------ smoothing leakage (plan item 6)


def test_guard_removes_smoothing_leakage_into_the_reference() -> None:
    rng = np.random.default_rng(4)
    n = 8000
    a = _on(n, *[(t, t + 40) for t in range(40, n - 120, 160)])
    b = _on(n, *[(t + 40, t + 80) for t in range(40, n - 120, 160)])  # B right after each A bout
    act = rng.poisson(0.05, (2, n)).astype(float)
    act[0] += rng.poisson(0.3, n) * a  # responds to A only
    s = _session(act, x=_space("x", [a], ["A"]), ref=_space("ref", [b], ["B"]))
    sigma = 0.3
    smooth = build("preprocess", {"name": "smooth_activity", "sigma_s": sigma})
    spec = AnalysisSpec(metric=AUROC(per_state_masks=True), states="x")

    def auc(guard_s: float) -> np.ndarray:
        masks = build(
            "preprocess",
            {"name": "state_masks", "states": "x", "reference": "ref", "guard_s": guard_s},
        )
        pre = [smooth, masks]
        return Pipeline(preprocess=pre, analyses=[spec]).run(s)[1].results[0].values[:, 0]

    leaky, guarded = auc(0.0), auc(2 * sigma)
    # Smoothing spreads the A response into the B frames right after each bout, which
    # lowers A vs B (here 0.93); a 2-sigma guard keeps those frames out (0.95).
    assert guarded[0] - leaky[0] > 0.01
    # a cell that ignores the behaviors stays at chance either way
    assert abs(guarded[1] - 0.5) < 0.05 and abs(leaky[1] - 0.5) < 0.05
