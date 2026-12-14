"""Writes auroc_bin_reference.json: the framework's auROC with per-behavior comparison masks, for
inputs that auroc.ts, auroc-bin.ts and auroc-run.ts (`aurocPlan`) reproduce. Four cases:

  binned        `Session.rebin(.., drop_mixed, mixed="state")` (a bin straddling one behavior's edge
                is left out for that behavior only), as the GUI's framework engine runs time bins
  guard         the `state_masks` step with a `guard_s` on frames (smoothing's guard)
  guard_binned  the guard, then bins
  pair          behavior A against B: `state_masks` with `reference` and a guard, then bins

Each is compared on `AUROC(per_state_masks=True)` through `shuffle_test`. Run with the python of a
framework checkout that has `state_masks` (backend-framework, commit 24f3802 or later):

    <checkout>/.venv/bin/python make_auroc_bin_reference.py

The data are synthetic: sparse events (mostly exact zeros), two overlapping behaviors with
short bouts, one excited cell, excluded gaps, and a speed signal with a missing value.
"""

import json
from pathlib import Path

import numpy as np

from cabana import build
from cabana._metrics._auroc import AUROC
from cabana._models import Session, StateSpace
from cabana._shuffle import ShuffleConfig, shuffle_test

rng = np.random.default_rng(8)
fs, n, cells, n_shuf, bin_s = 20.0, 2400, 12, 200, 0.5
onehot = np.zeros((n, 2), bool)
for s, (dur, gap) in enumerate([(30, 150), (45, 200)]):  # bouts, in frames
    t = int(rng.integers(0, gap))
    while t < n:
        onehot[t : t + dur, s] = True
        t += dur + int(rng.integers(gap // 2, gap * 3 // 2))
rate = np.full((cells, n), 0.03)
rate[0] += 0.15 * onehot[:, 0]  # excited by the first behavior
act = rng.poisson(rate) * rng.gamma(2.0, 0.5, (cells, n))
mask = np.ones(n, bool)
for a, b in [(0, 37), (700, 763), (1500, 1504)]:  # gaps that start and end inside bins
    mask[a:b] = False
speed = np.abs(rng.normal(3.0, 1.0, n))
speed[333] = np.nan


def space(name, cols, names):
    return StateSpace(
        name=name,
        onehot=np.stack(cols, axis=1),
        state_names=names,
        kind="bouts",
        exclusive=False,
    )


def make_session(spaces):
    return Session(
        activity=act,
        t=np.arange(n) / fs,
        fs=fs,
        cell_ids=[str(c) for c in range(cells)],
        states=spaces,
        masks={"include": mask},
        signals={"speed": speed},
    )


nn = lambda a: [None if not np.isfinite(v) else float(v) for v in np.asarray(a, float).ravel()]
cfg = ShuffleConfig(n_shuffles=n_shuf, min_shift_s=5.0, seed=0)
guard_s = 0.3
target = space("auroc_target", [onehot[:, 0], onehot[:, 1]], ["A", "B"])


def run(sess, space_name="auroc_target"):
    """The case's data and what the framework returns for it."""
    st = sess.states[space_name]
    keys = [f"{space_name}:{s}" for s in st.state_names]
    metric = AUROC(per_state_masks=True)
    metric.configure(sess, space_name)
    r = shuffle_test(metric, sess.activity, st, sess.masks["include"], cfg, sess.fs)
    rebin = sess.meta.get("rebin")
    return {
        "frames": int(sess.n_time),
        "fs": float(sess.fs),
        "neural": nn(sess.activity),
        "onehot": st.onehot.T.astype(int).tolist(),
        "mask": sess.masks["include"].astype(int).tolist(),
        "behavior_mask": [sess.masks[k].astype(int).tolist() for k in keys],
        "speed": nn(sess.signals["speed"]),
        "mixed_dropped": [rebin["mixed_bins_dropped"][k] for k in keys] if rebin else None,
        "support_none": st.support is None,
        "shifts": r.shifts.tolist(),
        "observed": nn(r.observed),
        "p": nn(r.p_value),
        "tied": nn(metric.extras(sess.activity, st, sess.masks["include"], sess.fs)["tied_pairs"]),
    }


def guarded(sess, **kw):
    step = {"name": "state_masks", "states": "auroc_target", "guard_s": guard_s, **kw}
    return build("preprocess", step).apply(sess)


def binned(sess):
    return sess.rebin(bin_s, "sum", 1.0, drop_mixed=["auroc_target"], mixed="state")


base = make_session({"auroc_target": target})
pair_sess = make_session(
    {
        "auroc_target": space("auroc_target", [onehot[:, 0]], ["A"]),
        "auroc_ref": space("auroc_ref", [onehot[:, 1]], ["B"]),
    }
)
cases = {
    "binned": run(binned(base)),
    "guard": run(guarded(base)),
    "guard_binned": run(binned(guarded(base))),
    "pair": run(binned(guarded(pair_sess, reference="auroc_ref"))),
}
cases["pair"]["guard_s"] = guard_s
cases["guard"]["guard_s"] = guard_s
cases["guard_binned"]["guard_s"] = guard_s

ref = {
    "fs": fs,
    "frames": n,
    "cells": cells,
    "states": 2,
    "bin_s": bin_s,
    "neural": nn(act),
    "onehot": onehot.T.astype(int).tolist(),
    "mask": mask.astype(int).tolist(),
    "speed": nn(speed),
    "cases": cases,
}
Path(__file__).with_name("auroc_bin_reference.json").write_text(json.dumps(ref))
for name, c in cases.items():
    kept = [int(sum(m)) for m in c["behavior_mask"]]
    print(name, "frames", c["frames"], "per-behavior kept", kept, "mixed", c["mixed_dropped"])
    print("  cell 0 auROC", c["observed"][:2], "p", c["p"][:2])
