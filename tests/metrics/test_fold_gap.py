"""Temporal gap between training and test frames (``fold_gap_s``) in the decoders."""

import numpy as np
import pydantic
import pytest

import cabana
from cabana import build
from cabana._kernels import contiguous_folds, fold_splits, gap_frames
from cabana._metrics._bayes import BayesianDecoder
from cabana._metrics._decode import DecodeStates
from cabana._models import StateSpace

FS = 10.0


def categorical(lab, n_states):
    oh = np.zeros((len(lab), n_states), bool)
    oh[np.arange(len(lab)), lab] = True
    return StateSpace(
        name="s",
        onehot=oh,
        state_names=[f"s{i}" for i in range(n_states)],
        kind="categorical",
        exclusive=True,
    )


@pytest.fixture(scope="module")
def behavior():
    """Three blocky behaviors, each driving its own cells (deconvolved-like sparse events)."""
    rng = np.random.default_rng(0)
    n = 3000
    lab = (np.arange(n) // 40) % 3
    act = (rng.random((30, n)) < 0.05).astype(float)
    for s in range(3):
        on = lab == s
        act[10 * s : 10 * s + 10, on] += rng.random((10, on.sum())) < 0.4
    mask = np.ones(n, bool)
    mask[1200:1260] = False  # a masked stretch: gaps are counted in recording frames
    return act, categorical(lab, 3), mask


@pytest.fixture(scope="module")
def position():
    s = cabana.simulate_session(duration_s=300, n_cells=60, seed=3)
    for t in [
        {"name": "resample_signal", "source": "position"},
        {"name": "speed"},
        {"name": "bin_grid", "signals": ["x", "y"], "bin_size": 50.0, "output": "position"},
    ]:
        s = build("transform", t).apply(s)
    s = build("preprocess", {"name": "speed_threshold", "min_speed": 20.0}).apply(s)
    return s, s.states["position"], s.masks["speed"]


def _min_separation(frames, test, train):
    """Smallest distance in recording frames between any training and any test frame."""
    return np.abs(frames[train][:, None] - frames[test][None, :]).min()


# ---------------------------------------------------------------- kernel


def test_gap_frames_rounds_up():
    assert gap_frames(0.0, 30.0) == 0
    assert gap_frames(1.0, 30.0) == 30  # no float creep to 31
    assert gap_frames(0.01, 30.0) == 1
    assert gap_frames(0.25, 22.5) == 6
    with pytest.raises(ValueError, match=">= 0"):
        gap_frames(-1.0, 30.0)


def test_zero_gap_is_plain_contiguous_folds():
    frames = np.r_[0:50, 70:130]
    fold = contiguous_folds(frames.size, 4)
    for f, (te, tr) in enumerate(fold_splits(frames, 4, 0)):
        np.testing.assert_array_equal(te, fold == f)
        np.testing.assert_array_equal(tr, fold != f)


@pytest.mark.parametrize("exclude", [1, 7, 25])
def test_gap_separation_edges_and_no_overlap(exclude):
    frames = np.r_[0:200, 260:500]  # used frames with a masked stretch
    n_folds = 5
    splits = list(fold_splits(frames, n_folds, exclude))
    for f, (te, tr) in enumerate(splits):
        assert not (te & tr).any()
        assert te.any() and tr.any()
        # at least `exclude` recording frames lie between training and test
        assert _min_separation(frames, te, tr) >= exclude + 1
        t0, t1 = frames[te][0], frames[te][-1]
        dropped = frames[~te & ~tr]
        # only frames next to the test block are dropped, and all of them are
        assert np.all((np.abs(dropped - t0) <= exclude) | (np.abs(dropped - t1) <= exclude))
        near = (frames >= t0 - exclude) & (frames <= t1 + exclude) & ~te
        np.testing.assert_array_equal(near, ~te & ~tr)
        if f == 0:  # one-sided gap at the recording start
            assert (dropped > t1).all()
        if f == n_folds - 1:  # and at the end
            assert (dropped < t0).all()
    # the test blocks still cover every frame exactly once
    np.testing.assert_array_equal(sum(te.astype(int) for te, _ in splits), 1)


def test_gap_counts_masked_frames():
    frames = np.r_[0:100, 150:250]  # 50 masked frames between the halves
    te, tr = list(fold_splits(frames, 2, 30))[0]
    # the first training frame after the test block is frame 150: 50 frames away > 30
    assert frames[tr][0] == 150 and tr.sum() == 100


def test_gap_too_large_raises():
    with pytest.raises(ValueError, match="no training frames.*smaller fold_gap_s or more folds"):
        list(fold_splits(np.arange(100), 2, 60))


# ---------------------------------------------------------------- Bayesian decoder


class _SpyBayes(BayesianDecoder):
    """Records each fold's training rows and test features."""

    def _loglik_gaussian(self, xtr, oh_tr, s_te, topology):
        self.__dict__.setdefault("_seen", []).append((oh_tr.shape[0], s_te.copy()))
        return super()._loglik_gaussian(xtr, oh_tr, s_te, topology)


def _used(st, mask):
    return np.flatnonzero(mask & (st.labels() >= 0))


def test_bayes_zero_gap_matches_default(behavior, position):
    act, st, mask = behavior
    a = BayesianDecoder().extras(act, st, mask, FS)
    b = BayesianDecoder(fold_gap_s=0.0).extras(act, st, mask, FS)
    for k in a:
        np.testing.assert_array_equal(a[k], b[k])
    assert b["fold_exclusion_frames"][0] == 0
    s, pst, pmask = position
    a = BayesianDecoder().extras(s.activity, pst, pmask, s.fs)
    b = BayesianDecoder(fold_gap_s=0.0).extras(s.activity, pst, pmask, s.fs)
    np.testing.assert_array_equal(a["decoded"], b["decoded"])


def test_bayes_gap_changes_training_and_adds_half_window(behavior):
    act, st, mask = behavior
    n_used = _used(st, mask).size
    m = _SpyBayes(fold_gap_s=2.0, window_s=1.0)  # 20 frames + 5 (half of 11)
    ex = m.extras(act, st, mask, FS)
    assert ex["fold_exclusion_frames"][0] == 20 + 5
    base = BayesianDecoder(window_s=1.0).extras(act, st, mask, FS)
    n0, n1 = base["n_train_frames"], ex["n_train_frames"]
    # edge folds lose one side, inner folds both sides
    assert n0[0] - n1[0] == 25 and n0[-1] - n1[-1] == 25
    assert n0[2] - n1[2] == 50 and n0[3] - n1[3] == 50
    # fold 2 ends at frame 1175; masked frames 1200-1259 fill part of its gap
    assert n0[1] - n1[1] == 25 + 24
    assert (n0 == n_used - np.bincount(contiguous_folds(n_used, 5))).all()
    # the decoder trained on exactly those frames
    assert [k for k, _ in m._seen] == n1.tolist()
    # every used frame is still decoded once
    assert (ex["decoded"][_used(st, mask)] >= 0).all()


@pytest.mark.parametrize("gap", [0.0, 1.0])
def test_bayes_test_window_never_reads_training_frames(behavior, gap):
    """Changing a fold's training activity must not change that fold's test features."""
    act, st, mask = behavior
    kw = dict(fold_gap_s=gap, window_s=1.0)
    ref = _SpyBayes(**kw)
    ref.compute(act, st, mask, FS)
    idx = _used(st, mask)
    exclude = BayesianDecoder(**kw).extras(act, st, mask, FS)["fold_exclusion_frames"][0]
    rng = np.random.default_rng(1)
    changed = []
    for f, (_, tr) in enumerate(fold_splits(idx, 5, exclude)):
        alt = act.copy()
        alt[:, idx[tr]] = rng.random((act.shape[0], tr.sum())) < 0.5
        spy = _SpyBayes(**kw)
        spy.compute(alt, st, mask, FS)
        changed.append(not np.array_equal(spy._seen[f][1], ref._seen[f][1]))
    if gap == 0:
        assert any(changed)  # the check is sensitive: without a gap windows cross the border
    else:
        assert not any(changed)


@pytest.mark.parametrize("lik", ["gaussian", "poisson", "empirical"])
def test_bayes_fit_sees_only_gapped_training_frames(behavior, lik, monkeypatch):
    act, st, mask = behavior
    seen = []
    orig_maps = BayesianDecoder._maps
    orig_emp = BayesianDecoder._fit_empirical

    def maps(self, x, oh, topology):
        seen.append(("maps", oh.shape[0]))
        return orig_maps(self, x, oh, topology)

    def emp(self, activity, states, train_full):
        seen.append(("emp", int(train_full.sum())))
        return orig_emp(self, activity, states, train_full)

    monkeypatch.setattr(BayesianDecoder, "_maps", maps)
    monkeypatch.setattr(BayesianDecoder, "_fit_empirical", emp)
    m = BayesianDecoder(likelihood=lik, fold_gap_s=1.5)
    ex = m.extras(act, st, mask, FS)
    n_tr = ex["n_train_frames"].tolist()
    seen.clear()
    m.compute(act, st, mask, FS)
    if lik == "poisson":
        assert [n for _, n in seen] == n_tr
    elif lik == "empirical":
        assert [n for _, n in seen] == n_tr
    else:  # gaussian: per-trial-block maps that together cover the training frames
        per_fold = np.split(np.array([n for _, n in seen]), 5)
        assert [int(b.sum()) for b in per_fold] == n_tr


def test_bayes_position_with_gap(position):
    s, st, mask = position
    m = BayesianDecoder(fold_gap_s=2.0)
    ex = m.extras(s.activity, st, mask, s.fs)
    w = 2 * int(round(0.25 * s.fs / 2)) + 1
    assert ex["fold_exclusion_frames"][0] == gap_frames(2.0, s.fs) + w // 2
    base = BayesianDecoder().extras(s.activity, st, mask, s.fs)
    assert (ex["n_train_frames"] < base["n_train_frames"]).all()
    assert ex["error_overall"][0] < 0.8 * ex["chance_error"][0]
    idx = _used(st, mask)
    for te, tr in fold_splits(idx, 5, ex["fold_exclusion_frames"][0]):
        sep = _min_separation(idx, te, tr) / s.fs
        assert sep > 2.0 + (w // 2) / s.fs - 1e-9
    again = BayesianDecoder(fold_gap_s=2.0).extras(s.activity, st, mask, s.fs)
    np.testing.assert_array_equal(ex["decoded"], again["decoded"])


def test_bayes_bad_gaps(behavior):
    act, st, mask = behavior
    for bad in (-1.0, float("nan"), float("inf")):
        with pytest.raises(pydantic.ValidationError, match="fold_gap_s"):
            BayesianDecoder(fold_gap_s=bad)
    with pytest.raises(ValueError, match="no training frames"):
        BayesianDecoder(fold_gap_s=200.0, n_folds=2).compute(act, st, mask, FS)


def test_bayes_gap_through_build():
    m = build("metric", {"name": "bayesian_decoder", "fold_gap_s": 1.0})
    assert isinstance(m, BayesianDecoder) and m.fold_gap_s == 1.0


# ---------------------------------------------------------------- logistic regression


@pytest.mark.parametrize("mode", ["one_vs_rest", "multiclass"])
def test_logistic_gap(behavior, mode, monkeypatch):
    act, st, mask = behavior
    kw = dict(classifier="logistic", mode=mode)
    base = DecodeStates(**kw).extras(act, st, mask, FS)
    zero = DecodeStates(fold_gap_s=0.0, **kw).extras(act, st, mask, FS)
    for k in base:
        np.testing.assert_array_equal(base[k], zero[k])

    sizes = []
    orig = DecodeStates._fit_predict

    def spy(self, xtr, ytr, xte, rng):
        sizes.append((xtr.shape[0], xte.shape[0]))
        return orig(self, xtr, ytr, xte, rng)

    monkeypatch.setattr(DecodeStates, "_fit_predict", spy)
    m = DecodeStates(fold_gap_s=3.0, **kw)
    ex = m.extras(act, st, mask, FS)
    assert ex["fold_exclusion_frames"][0] == 30  # no half window: features are per frame
    n_tr = ex["n_train_frames"]
    assert n_tr[0] == base["n_train_frames"][0] - 30
    assert n_tr[2] == base["n_train_frames"][2] - 60
    # the scaler and classifier were fitted on the gapped training frames only
    per_call = np.array([n for n, _ in sizes]).reshape(-1, 5)
    assert (per_call == n_tr).all()
    assert np.isfinite(ex["accuracy_overall"][0]) and ex["accuracy_overall"][0] > 0.6


def test_logistic_seeded_subsample_reproduces(behavior):
    act, st, mask = behavior
    kw = dict(classifier="logistic", balance="subsample", fold_gap_s=2.0, seed=7)
    a = DecodeStates(**kw).extras(act, st, mask, FS)
    b = DecodeStates(**kw).extras(act, st, mask, FS)
    for k in a:
        np.testing.assert_array_equal(a[k], b[k])


def test_logistic_bad_gaps(behavior):
    act, st, mask = behavior
    with pytest.raises(pydantic.ValidationError, match="fold_gap_s"):
        DecodeStates(fold_gap_s=-0.5)
    with pytest.raises(ValueError, match="no training frames"):
        DecodeStates(fold_gap_s=200.0, n_folds=2).compute(act, st, mask, FS)
