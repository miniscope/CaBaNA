"""Writes auroc_bin_reference.json: the framework's auROC on time bins (`Session.rebin` with
`drop_mixed` and every frame required, as the GUI's framework engine runs it) for inputs that
auroc-bin.ts and auroc.ts reproduce. Run with the python of a framework checkout that has
`drop_mixed` (backend-framework after PR #15):

    <checkout>/.venv/bin/python make_auroc_bin_reference.py

The data are synthetic: sparse events (mostly exact zeros), two overlapping behaviors with
short bouts, one excited cell, excluded gaps, and a speed signal with a missing value.
"""

import json
from pathlib import Path

import numpy as np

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

session = Session(
    activity=act,
    t=np.arange(n) / fs,
    fs=fs,
    cell_ids=[str(c) for c in range(cells)],
    states={
        "auroc_target": StateSpace(
            name="auroc_target",
            onehot=onehot,
            state_names=["A", "B"],
            kind="bouts",
            exclusive=False,
        )
    },
    masks={"include": mask},
    signals={"speed": speed},
)
binned = session.rebin(bin_s, "sum", 1.0, drop_mixed=["auroc_target"])
st = binned.states["auroc_target"]
used = binned.masks["include"] & st.support
cfg = ShuffleConfig(n_shuffles=n_shuf, min_shift_s=5.0, seed=0)
r = shuffle_test(AUROC(min_frames=20), binned.activity, st, used, cfg, binned.fs)
nn = lambda a: [None if not np.isfinite(v) else float(v) for v in np.asarray(a, float).ravel()]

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
    "binned": {
        "frames": int(binned.n_time),
        "fs": float(binned.fs),
        "neural": nn(binned.activity),
        "onehot": st.onehot.T.astype(int).tolist(),
        "mask": used.astype(int).tolist(),
        "speed": nn(binned.signals["speed"]),
        "mixed_dropped": binned.meta["rebin"]["mixed_bins_dropped"]["auroc_target"],
    },
    "shifts": r.shifts.tolist(),
    "observed": nn(r.observed),
    "p": nn(r.p_value),
}
Path(__file__).with_name("auroc_bin_reference.json").write_text(json.dumps(ref))
print("bins", binned.n_time, "kept", int(used.sum()), "mixed", ref["binned"]["mixed_dropped"])
print("cell 0 auROC", r.observed[0], "p", r.p_value[0])
