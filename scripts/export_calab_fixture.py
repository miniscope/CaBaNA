"""Write the fixture that CaLab's port of CaBaNA must reproduce.

Usage (repo root)::

    .venv/bin/python scripts/export_calab_fixture.py <CaLab>/crates/cabana/tests/fixtures/framework.json

The framework is the reference for CaBaNA's methods; CaLab's Rust port checks itself against this
file (``crates/cabana/tests/framework_parity.rs``). It holds the framework defaults the port mirrors
(place, auROC and PETH), seeded cases of split-half stability, of autocorrelation times, of the
max-statistic correction, of smoothed rate maps, of held-out smoothing scores and of the place-field
ratio, of per-state auROC masks and of place-cell reporting (bias-corrected information,
events and frames used) and of the corrected auROC magnitude, each with the framework's outputs. Regenerate it after a
framework change the port should follow, and commit it in CaLab with the framework commit it names.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import yaml

from cabana import (
    AUROC,
    PETH,
    InformationContent,
    PlaceFields,
    RebinTime,
    Session,
    SplitHalfStability,
    build,
)
from cabana._kernels import rate_map
from cabana._metrics._events import event_onsets
from cabana._nulls import CovariateMatchedShift, _dilate, _free_starts, draw_shifts
from cabana._models import GridTopology, StateSpace
from cabana._selectors import DEFAULT_CANDIDATES_BINS, AutoSmoothSigma, heldout_smoothing_scores
from cabana._selectors_null import (
    AutoNullTimescale,
    _rows_taus,
    autocorrelation_time,
    state_autocorrelation_time,
)
from cabana._shuffle import _max_stat_p, _p_values

sys.path.insert(0, str(Path(__file__).resolve().parent))
from calab_auroc_reporting import corrected_magnitude_case, still_reference_case  # noqa: E402
from calab_peth_reporting import modulation_index_case  # noqa: E402
from calab_place_reporting import place_reporting_case  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def grid_states(labels: np.ndarray, nx: int, ny: int, topology: bool = False) -> StateSpace:
    """One state per bin, bin = ix + iy * nx; label -1 is no bin. With ``topology``, a grid of
    1-unit bins (shape ``(ny, nx)``, so the flat index is ``ix + iy * nx``)."""
    n = nx * ny
    onehot = np.zeros((labels.size, n), dtype=bool)
    ok = labels >= 0
    onehot[np.flatnonzero(ok), labels[ok]] = True
    kw: dict = {"kind": "categorical"}
    if topology:
        kw = {
            "kind": "grid",
            "topology": GridTopology(
                shape=(ny, nx),
                edges=[np.arange(ny + 1.0), np.arange(nx + 1.0)],
                axis_names=["y", "x"],
            ),
        }
    return StateSpace(
        name="position",
        onehot=onehot,
        state_names=[str(i) for i in range(n)],
        exclusive=True,
        **kw,
    )


def walk(rng: np.random.Generator, n_frames: int, nx: int, ny: int) -> np.ndarray:
    """A random walk over the bins, staying put about half the time."""
    ix, iy, out = 0, 0, []
    for _ in range(n_frames):
        if rng.random() < 0.5:
            ix = int(np.clip(ix + rng.integers(-1, 2), 0, nx - 1))
            iy = int(np.clip(iy + rng.integers(-1, 2), 0, ny - 1))
        out.append(ix + iy * nx)
    return np.array(out)


def nan_to_none(a: np.ndarray) -> list:
    return [None if not np.isfinite(v) else float(v) for v in np.ravel(a)]


def stability_case(
    name: str, seed: int, n_frames: int, fs: float, nx: int, ny: int, odd: bool
) -> dict:
    """Seeded labels, a moving mask with still stretches, and cells of known kinds."""
    rng = np.random.default_rng(seed)
    labels = walk(rng, n_frames, nx, ny)
    mask = np.ones(n_frames, dtype=bool)
    for start in rng.choice(n_frames - 10, size=4, replace=False):
        mask[start : start + int(rng.integers(3, 10))] = False
    if mask.sum() % 2 != odd:
        mask[-1] = not mask[-1]
    t = np.arange(n_frames)
    late = t >= n_frames // 2
    cells = np.stack(
        [
            (labels == 1) * 2.0 + rng.random(n_frames) * 0.2,  # stable place cell
            np.where(late, labels == nx * ny - 1, labels == 0) * 2.0,  # remaps at mid-session
            np.zeros(n_frames),  # silent: flat maps, r is NaN
            rng.exponential(1.0, n_frames) * (rng.random(n_frames) < 0.2),  # sparse, untuned
        ]
    )
    states = grid_states(labels, nx, ny)
    metric = SplitHalfStability()
    r = metric.compute(cells, states, mask, fs)
    ex = metric.extras(cells, states, mask, fs)
    return {
        "name": name,
        "fs_hz": fs,
        "nx": nx,
        "ny": ny,
        "labels": labels.tolist(),
        "moving": mask.astype(int).tolist(),
        "activity": [row.tolist() for row in cells],
        "stability": nan_to_none(r),
        "rate_map_a": [nan_to_none(m) for m in ex["rate_map_a"]],
        "rate_map_b": [nan_to_none(m) for m in ex["rate_map_b"]],
    }


def recipe_correction(name: str) -> str:
    """The correction of a recipe's first analysis, under the port's names."""
    rec = yaml.safe_load((ROOT / "src/cabana/recipes" / f"{name}.yaml").read_text())
    c = rec["pipeline"]["analyses"][0]["shuffle"]["correction"]
    return {"none": "none", "max_stat": "max_stat", "bh": "benjamini_hochberg"}[c]


def ar1(rng: np.random.Generator, n: int, rho: float) -> np.ndarray:
    x = np.empty(n)
    x[0] = rng.standard_normal()
    for t in range(1, n):
        x[t] = rho * x[t - 1] + rng.standard_normal()
    return x


def bouts(rng: np.random.Generator, n: int, mean_len: int) -> np.ndarray:
    """A 0/1 series of bouts about ``mean_len`` frames long, on about a third of the time."""
    x = np.zeros(n, dtype=bool)
    t = int(rng.integers(0, mean_len))
    while t < n:
        length = int(rng.integers(mean_len // 2, 3 * mean_len // 2 + 1))
        x[t : t + length] = True
        t += length + int(rng.integers(mean_len, 3 * mean_len))
    return x


def event_onset_cases() -> list[dict]:
    """Seeded 0/1 labels at 10 Hz and the onset frames the framework's PETH keeps under its
    duration and gap rules. The first frame is off, so every run has an observed onset."""
    rng = np.random.default_rng(13)
    fs, out = 10.0, []
    for min_duration_s, min_gap_s in [(1.5, 1.0), (0.5, 2.0), (1.0, 0.0)]:
        on = bouts(rng, 600, 12)
        on[0] = False
        states = StateSpace(
            name="label",
            onehot=on[:, None],
            state_names=["on"],
            exclusive=False,
            kind="categorical",
        )
        mask = np.ones(on.size, dtype=bool)
        kept = event_onsets(states, mask, fs, min_duration_s=min_duration_s, min_gap_s=min_gap_s)
        out.append(
            {
                "fs_hz": fs,
                "min_epoch_s": min_duration_s,
                "min_gap_s": min_gap_s,
                "on": on.astype(int).tolist(),
                "onsets": kept[0].tolist(),
            }
        )
    return out


def peth_band_case() -> dict:
    """Irregular onsets, a responding, an inhibited and an untuned cell: the studentized
    response and its shifted values, and the simultaneous band's threshold and latency."""
    rng = np.random.default_rng(17)
    n, fs = 2400, 10.0
    onsets = np.cumsum(rng.integers(70, 130, size=40)) + 50
    onsets = onsets[onsets < n - 60]
    on = np.zeros(n, dtype=bool)
    for o in onsets:
        on[o : o + 20] = True
    states = StateSpace(
        name="label",
        onehot=on[:, None],
        state_names=["on"],
        exclusive=False,
        kind="categorical",
    )
    activity = rng.normal(size=(3, n))
    for o in onsets:
        activity[0, o + 3 : o + 15] += 1.0
        activity[1, o + 5 : o + 12] -= 0.8
    # Three decimals keep the file small; the framework computes on the values written.
    activity = activity.round(3)
    mask = np.ones(n, dtype=bool)
    peth = PETH(statistic="studentized", null_band=True, band="simultaneous", bin_s=0.1)
    kept = peth.valid_onsets(states, mask, fs)[0]
    # The band's shifts, drawn as PETH._band draws them.
    shifts = draw_shifts(
        n, peth.n_null, int(round(peth.min_shift_s * fs)), np.random.default_rng(peth.null_seed)
    )
    extras = peth.extras(activity, states, mask, fs)
    return {
        "fs_hz": fs,
        "bin_s": peth.bin_s,
        "latency_hold_s": peth.latency_hold_s,
        "activity": activity.tolist(),
        "onsets": kept.tolist(),
        "shifts": shifts.tolist(),
        "t": peth.compute(activity, states, mask, fs)[:, 0].tolist(),
        "null_t": peth.compute_shifted(activity, states, mask, fs, shifts)[:, :, 0].T.tolist(),
        "sim_threshold": extras["peth_sim_threshold"][:, 0].tolist(),
        "latency_s": nan_to_none(extras["latency_s"][:, 0]),
    }


def speed_balance_case() -> dict:
    """A seeded speed, three behaviors and candidate shifts: the framework's balance of each
    shift and behavior under both statistics (covariate_matched_shift's ``_stat_matrix``)."""
    rng = np.random.default_rng(23)
    n = 1500
    speed = np.abs(ar1(rng, n, 0.98) * 5 + 4).round(3)
    behaviors = [bouts(rng, n, 30) for _ in range(3)]
    behaviors[0] &= speed > 5  # a behavior done at speed
    groups = [np.flatnonzero(b) for b in behaviors]
    shifts = rng.integers(20, n - 20, size=40)
    out = {
        "speed": speed.tolist(),
        "groups": [g.tolist() for g in groups],
        "shifts": shifts.tolist(),
    }
    for statistic in ("mean", "ks"):
        null = CovariateMatchedShift(statistic=statistic)
        out[statistic] = null._stat_matrix(speed, groups, shifts).tolist()
    return out


def free_onset_cases() -> list:
    """Occupied and scored frames, a gap and a bout length: the onsets bout_shuffle chooses
    from (``_free_starts`` of the scored frames outside ``_dilate`` of the occupied ones)."""
    rng = np.random.default_rng(29)
    out = []
    for n, gap, length in [(60, 0, 3), (60, 2, 4), (200, 5, 12), (200, 0, 1), (40, 3, 30)]:
        occupied = rng.random(n) < 0.08
        scored = rng.random(n) < 0.9
        free = ~_dilate(occupied, gap) & scored
        out.append(
            {
                "occupied": occupied.astype(int).tolist(),
                "scored": scored.astype(int).tolist(),
                "gap": gap,
                "length": length,
                "dilated": _dilate(occupied, gap).astype(int).tolist(),
                "starts": _free_starts(free, length).tolist(),
            }
        )
    return out


def auroc_state_mask_cases() -> dict:
    """Seeded sparse events and two overlapping behaviors at 10 Hz, compared on the framework's
    per-state masks (``state_masks`` guard and reference, ``rebin_time(mixed="state")``,
    ``AUROC(per_state_masks=True)``): values, values under shifts, group sizes and ``tied_pairs``.
    Each vs rest compares A and B with all other frames; a pair compares A with B."""
    rng = np.random.default_rng(31)
    n, fs = 600, 10.0
    a, b = bouts(rng, n, 25), bouts(rng, n, 30)
    act = rng.poisson(0.15, (3, n)) * rng.gamma(2.0, 0.5, (3, n))
    act[0] += rng.poisson(0.6, n) * a  # responds to A
    act[1] += rng.poisson(0.6, n) * b  # responds to B; the third cell is untuned
    act = act.round(2)  # sparse: most frames are tied zeros

    def space(name: str, cols: list[np.ndarray], names: list[str]) -> StateSpace:
        onehot = np.stack(cols, axis=1)
        return StateSpace(
            name=name, onehot=onehot, state_names=names, kind="bouts", exclusive=False
        )

    out = []
    for name, guard_s, bin_s, pair in [
        ("bins", 0.0, 0.5, False),
        ("guard", 0.3, 0.0, False),
        ("guard with bins", 0.3, 0.5, False),
        ("A vs B", 0.0, 0.0, True),
        ("A vs B, guard with bins", 0.3, 0.5, True),
    ]:
        states = (
            {"x": space("x", [a], ["A"]), "ref": space("ref", [b], ["B"])}
            if pair
            else {"x": space("x", [a, b], ["A", "B"])}
        )
        s = Session(
            activity=act, t=np.arange(n) / fs, fs=fs, cell_ids=["0", "1", "2"], states=states
        )
        step = {"name": "state_masks", "states": "x", "guard_s": guard_s}
        s = build("preprocess", {**step, **({"reference": "ref"} if pair else {})}).apply(s)
        if bin_s:
            s = RebinTime(
                bin_s=bin_s,
                activity_method="sum",
                min_fraction=1.0,
                drop_mixed=["x"],
                mixed="state",
            ).apply(s)
        metric = AUROC(per_state_masks=True)
        metric.configure(s, "x")
        sp, mask = s.states["x"], np.ones(s.n_time, dtype=bool)
        shifts = rng.integers(1, s.n_time, size=6)
        null = metric.compute_shifted(s.activity, sp, mask, s.fs, shifts)
        extras = metric.extras(s.activity, sp, mask, s.fs)
        kept = np.stack([s.masks[f"x:{k}"] for k in sp.state_names], axis=1)
        out.append(
            {
                "name": name,
                "guard_s": guard_s,
                "time_bin_s": bin_s,
                "pair": pair,
                "shifts": shifts.tolist(),
                # per comparison, per cell (and per shift)
                "auroc": [nan_to_none(c) for c in metric.compute(s.activity, sp, mask, s.fs).T],
                "null": [[nan_to_none(null[i, :, j]) for i in range(len(shifts))] for j in
                         range(sp.n_states)],
                "n_pos": extras["n_in_state"].tolist(),
                "n_neg": (kept.sum(axis=0) - extras["n_in_state"]).tolist(),
                "tied_pairs": [nan_to_none(c) for c in extras["tied_pairs"].T],
            }
        )  # fmt: skip
    return {
        "fs_hz": fs,
        "min_group_s": AUROC().min_s,
        "a": a.astype(int).tolist(),
        "b": b.astype(int).tolist(),
        "activity": act.tolist(),
        "cases": out,
    }


def autocorrelation_cases() -> dict:
    """Seeded series, some with masked frames, and the framework's autocorrelation times."""
    rng = np.random.default_rng(3)
    fs, n = 20.0, 1200
    mask = np.ones(n, dtype=bool)
    for start in rng.choice(n - 40, size=6, replace=False):
        mask[start : start + int(rng.integers(5, 40))] = False
    events = rng.exponential(1.0, (5, n)) * (rng.random((5, n)) < 0.05)
    cases = []
    for name, x, m in [
        ("AR(1) rho 0.9", ar1(rng, n, 0.9), None),
        ("AR(1) rho 0.98, masked", ar1(rng, n, 0.98), mask),
        ("sparse events", events[0], None),
        ("slow sine", np.sin(np.arange(n) / 400.0), None),
    ]:
        cases.append(
            {
                "name": name,
                "fs_hz": fs,
                "x": x.tolist(),
                "valid": (np.ones(n, bool) if m is None else m).astype(int).tolist(),
                "tau_s": autocorrelation_time(x, fs, mask=m, max_lag_s=60.0),
            }
        )
    states = np.stack([bouts(rng, n, 30), bouts(rng, n, 80), np.zeros(n, bool)], axis=1)
    neural = np.vstack([events, ar1(rng, n, 0.95)[None]])
    taus = _rows_taus(neural, np.broadcast_to(mask, neural.shape), fs, 60.0)
    return {
        "series": cases,
        "states": {
            "fs_hz": fs,
            "member": [row.astype(int).tolist() for row in states.T],
            "valid": mask.astype(int).tolist(),
            "tau_s": state_autocorrelation_time(states, fs, mask, 60.0),
        },
        "neural": {
            "fs_hz": fs,
            "activity": [row.tolist() for row in neural],
            "valid": mask.astype(int).tolist(),
            "tau_s": float(np.median(taus[np.isfinite(taus)])),
        },
    }


def max_stat_cases() -> list[dict]:
    """Seeded nulls of cells x behaviours, one tuned cell, and the framework's adjusted p."""
    rng = np.random.default_rng(4)
    out = []
    for tail, n_shuf in [("upper", 99), ("two", 199)]:
        null = rng.standard_normal((n_shuf, 6, 3))
        null[: n_shuf // 4, 5, 2] = np.nan  # a behaviour undefined on some shuffles
        observed = rng.standard_normal((6, 3))
        observed[0, 1] = 3.0  # a responsive cell
        observed[4, 0] = np.nan  # a behaviour with no observed value
        p = _p_values(observed, null, tail)
        out.append(
            {
                "tail": tail,
                "null": [[nan_to_none(null[:, c, j]) for j in range(3)] for c in range(6)],
                "p": [nan_to_none(p[c]) for c in range(6)],
                "p_adj": [nan_to_none(row) for row in _max_stat_p(observed, null, tail, p)],
            }
        )
    return out


def rate_map_cases() -> list[dict]:
    """Seeded sums and occupancy on a 7 x 5 grid, some bins below the minimum occupancy."""
    rng = np.random.default_rng(5)
    nx, ny, fs, min_occ = 7, 5, 20.0, 0.15  # 3 frames
    occ = rng.integers(0, 8, nx * ny).astype(float)
    sums = rng.exponential(1.0, (2, nx * ny)) * occ
    out = []
    for sigma in (0.0, 0.5, 1.0, 1.5, 3.0):
        rate, _ = rate_map(sums, occ, fs, min_occ, (ny, nx), sigma)
        out.append({"sigma_bins": sigma, "rate": [nan_to_none(r) for r in rate]})
    return {
        "nx": nx,
        "ny": ny,
        "fs_hz": fs,
        "min_occupancy_s": min_occ,
        "occupancy_frames": occ.astype(int).tolist(),
        "sums": [row.tolist() for row in sums],
        "maps": out,
    }


def place_session_case() -> dict:
    """A walk with place, field and untuned cells: held-out smoothing scores and field ratios."""
    rng = np.random.default_rng(6)
    nx, ny, fs, n = 8, 6, 20.0, 3000
    labels = walk(rng, n, nx, ny)
    moving = np.ones(n, dtype=bool)
    for start in rng.choice(n - 40, size=8, replace=False):
        moving[start : start + int(rng.integers(5, 40))] = False
    ix, iy = labels % nx, labels // nx
    bump = lambda cx, cy, w: np.exp(-((ix - cx) ** 2 + (iy - cy) ** 2) / (2 * w * w))  # noqa: E731
    rates = np.stack([0.4 * bump(2, 2, 1.0), 0.4 * bump(6, 4, 2.0), np.full(n, 0.05)])
    activity = rng.exponential(1.0, rates.shape) * (rng.random(rates.shape) < rates)
    states = grid_states(labels, nx, ny, topology=True)
    session = Session(
        activity=activity, t=np.arange(n) / fs, fs=fs, states={"position": states},
        masks={"moving": moving},
    )  # fmt: skip
    mean, se = heldout_smoothing_scores(
        session, "position", list(DEFAULT_CANDIDATES_BINS), mask=moving, min_occupancy_s=0.05
    )
    best = int(np.argmax(mean))
    pick = int(np.flatnonzero(mean >= mean[best] - se[best]).min())  # AutoSmoothSigma's one-SE rule
    assert AutoSmoothSigma().n_folds == 5 and AutoSmoothSigma().one_se
    fields = {
        str(sigma): nan_to_none(
            PlaceFields(smooth_sigma_bins=sigma).compute(activity, states, moving, fs)
        )
        for sigma in (0.0, 1.0)
    }
    return {
        "nx": nx,
        "ny": ny,
        "fs_hz": fs,
        "labels": labels.tolist(),
        "moving": moving.astype(int).tolist(),
        "activity": [row.tolist() for row in activity],
        "candidates_bins": list(DEFAULT_CANDIDATES_BINS),
        "heldout_mean": mean.tolist(),
        "heldout_se": se.tolist(),
        "pick": pick,
        "field_min_occupancy_s": PlaceFields().min_occupancy_s,
        "min_field_bins": PlaceFields().min_field_bins,
        "field_ratio": fields,
    }


def main(out: Path) -> None:
    stability, peth, auto = SplitHalfStability(), PETH(), AutoNullTimescale()
    commit = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()
    fixture = {
        "source": {
            "repo": "miniscope/CaBaNA",
            "branch": "backend-framework",
            "commit": commit,
            "script": "scripts/export_calab_fixture.py",
        },
        # Framework defaults, under the port's parameter names.
        "defaults": {
            "place.min_occupancy_s": InformationContent().min_occupancy_s,
            "place.stability_split": (
                "first_second_half" if stability.n_blocks == 2 else "interleaved"
            ),
            "auroc.min_group_s": AUROC().min_s,
            "peth.pre_s": peth.pre_s,
            "peth.post_s": peth.post_s,
            "peth.baseline_start_s": peth.baseline_s[0],
            "peth.baseline_end_s": peth.baseline_s[1],
            "peth.response_start_s": peth.response_s[0],
            "peth.response_end_s": peth.response_s[1],
            "peth.min_events": peth.min_events,
            "peth.min_epoch_s": peth.min_duration_s,
            "peth.min_gap_s": peth.min_gap_s,
            "null.min_shift_multiple": auto.multiple,
            "null.min_shift_floor_s": auto.min_shift_floor_s,
            "null.min_shift_max_fraction": auto.max_fraction,
            "place.correction": recipe_correction("place_cell"),
            "place.field_threshold": PlaceFields().threshold,
            "place.field_min_occupancy_s": PlaceFields().min_occupancy_s,
            "auroc.correction": recipe_correction("social"),
        },
        "autocorrelation": autocorrelation_cases(),
        "max_stat": max_stat_cases(),
        "event_onsets": event_onset_cases(),
        "peth_band": peth_band_case(),
        "speed_balance": speed_balance_case(),
        "free_onsets": free_onset_cases(),
        "auroc_state_masks": (masks := auroc_state_mask_cases()),
        "auroc_reporting": corrected_magnitude_case(masks["cases"][0]),
        "auroc_still_reference": still_reference_case(),
        "peth_reporting": modulation_index_case(),
        "rate_maps": rate_map_cases(),
        "place_session": (place := place_session_case()),
        "place_reporting": place_reporting_case(place, grid_states),
        "stability": [
            # min_occupancy_s 0.05 s at 10 Hz is one frame: every visited bin counts.
            stability_case("10 Hz, even counted frames", 1, 240, 10.0, 3, 2, odd=False),
            # At 40 Hz a bin needs 2 frames in a half; an odd count puts the extra frame in half A.
            stability_case("40 Hz, odd counted frames", 2, 301, 40.0, 6, 4, odd=True),
        ],
    }
    text = json.dumps(fixture, indent=1)
    # Arrays of numbers on one line each, so the file stays short and its diffs readable.
    text = re.sub(r"\[[^\[\]{}\"]*\]", lambda m: re.sub(r"\s+", "", m.group()), text)
    out.write_text(text + "\n")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
