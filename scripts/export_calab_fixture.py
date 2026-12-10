"""Write the fixture that CaLab's port of CaBaNA must reproduce.

Usage (repo root)::

    .venv/bin/python scripts/export_calab_fixture.py <CaLab>/crates/cabana/tests/fixtures/framework.json

The framework is the reference for CaBaNA's methods; CaLab's Rust port checks itself against this
file (``crates/cabana/tests/framework_parity.rs``). It holds the framework defaults the port mirrors
(place, auROC and PETH) and seeded cases of split-half stability with the framework's outputs. Regenerate it after a
framework change the port should follow, and commit it in CaLab with the framework commit it names.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np

from cabana import AUROC, PETH, InformationContent, SplitHalfStability
from cabana._models import StateSpace

ROOT = Path(__file__).resolve().parent.parent


def grid_states(labels: np.ndarray, nx: int, ny: int) -> StateSpace:
    """One state per bin, bin = ix + iy * nx; label -1 is no bin."""
    n = nx * ny
    onehot = np.zeros((labels.size, n), dtype=bool)
    ok = labels >= 0
    onehot[np.flatnonzero(ok), labels[ok]] = True
    return StateSpace(
        name="position",
        onehot=onehot,
        state_names=[str(i) for i in range(n)],
        kind="categorical",
        exclusive=True,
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


def main(out: Path) -> None:
    stability, peth = SplitHalfStability(), PETH()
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
        },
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
