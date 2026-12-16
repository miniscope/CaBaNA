"""Per-state AUROC (Mann-Whitney) of cell activity, in vs. out of state."""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from typing import ClassVar, Literal

import numpy as np
from pydantic import Field, PrivateAttr
from scipy.stats import rankdata

from .._models import Session, StateSpace
from .._registry import Metric, register
from .._results import Tail
from .._shuffle import in_shuffle_worker, shifted_sums

_MAX_WORKERS = 8
_MEM_BUDGET = 1_500_000_000  # bytes of per-shift scratch across worker threads


def _auroc_from_rank_sums(
    r1: np.ndarray, n1: np.ndarray, n0: np.ndarray, min_count: float
) -> np.ndarray:
    """``r1`` (..., n_cells, n_states); ``n1``/``n0`` (n_states,); NaN below ``min_count`` frames."""
    ok = (n1 >= min_count) & (n0 >= min_count)
    with np.errstate(invalid="ignore", divide="ignore"):
        auc = (r1 - n1 * (n1 + 1) / 2.0) / (n1 * n0)
    return np.where(ok, auc, np.nan)


def _masked_shifted_rank_sums(
    x: np.ndarray, onehot_masked: np.ndarray, mask: np.ndarray, shifts: np.ndarray
) -> np.ndarray:
    """Exact in-state rank sums ``R1`` of rolled, masked series, shape ``(n_shifts, n_cells, n_states)``.

    Rolling permutes frames, so dense ranks ``G`` of each full series are
    computed once and rolled.  For a shift, the masked rolled series has dense
    ranks ``g``; with ``F(i) = #{j < i} + 0.5 #{j == i}`` (self counted as 0.5)
    taken from a per-cell histogram of ``g``, ``R1 = sum_{i in state} F(i) + n1/2``.
    No sorting happens inside the shift loop.
    """
    n_cells, n_time = x.shape
    idx = np.flatnonzero(mask)
    m = onehot_masked.astype(np.float64)
    half_n1 = 0.5 * m.sum(axis=0)
    dense = np.empty((n_cells, n_time), dtype=np.intp)
    n_distinct = np.empty(n_cells, dtype=np.intp)
    for c in range(n_cells):
        u, inv = np.unique(x[c], return_inverse=True)
        dense[c] = inv.reshape(-1)
        n_distinct[c] = u.size
    width = int(n_distinct.max())
    offs = (np.arange(n_cells, dtype=np.intp) * width)[:, None]
    out = np.empty((shifts.size, n_cells, m.shape[1]), dtype=np.float64)

    def one(i: int) -> None:
        cols = (idx - int(shifts[i])) % n_time  # roll(x, k)[t] = x[t - k]
        flat = dense[:, cols]
        flat += offs
        h = np.bincount(flat.ravel(), minlength=n_cells * width)
        f_table = np.cumsum(h.reshape(n_cells, width), axis=1) - 0.5 * h.reshape(n_cells, width)
        out[i] = np.take(f_table.ravel(), flat) @ m + half_n1  # strictly-below + 0.5 * equal

    # numpy releases the GIL in take / cumsum / matmul; each shift is independent.
    per_shift_bytes = 3 * 8 * n_cells * max(idx.size, width)
    workers = max(
        1,
        min(_MAX_WORKERS, os.cpu_count() or 1, shifts.size, _MEM_BUDGET // max(per_shift_bytes, 1)),
    )
    if in_shuffle_worker():  # outer shuffle pool (n_jobs > 1) already uses the cores
        workers = 1
    if workers == 1:
        for i in range(shifts.size):
            one(i)
    else:
        with ThreadPoolExecutor(workers) as ex:
            list(ex.map(one, range(shifts.size)))
    return out


@register("metric")
class AUROC(Metric):
    """Mann-Whitney AUROC of activity on masked frames in a state vs. not in it.

    ``0.5`` is chance, ``> 0.5`` means higher activity in the state.  Works for
    exclusive and overlapping state spaces: "not in the state" is simply every
    other masked frame (including frames in no state, as long as they are in the
    mask).  Ties get average ranks.  Activity may be of any kind (rank-based), but
    on a fluorescence trace the value also tracks signal-to-noise: in the auROC
    parameter study, halving activity with the same tuning lowered the corrected
    magnitude on a calcium trace by 46%, and not on events.  Compare groups on events;
    ``cohort_table`` warns for trace kinds.

    Parameters
    ----------
    min_s : float, default 1.0
        A state needs at least this many seconds of masked frames both in and
        out of it (``n >= min_s * fs``); otherwise its AUROC is NaN.  Seconds,
        so the minimum does not depend on the frame rate.
    min_frames : int or None, default None
        When set, a frame count that replaces ``min_s``.

    Returns
    -------
    numpy.ndarray
        ``compute`` returns shape ``(n_cells, n_states)``; NaN for a cell whose
        masked activity contains NaN, or for under-sampled states.

    Notes
    -----
    **Tail.**  Default ``"two"``: a cell can be excited (AUROC > 0.5) or
    suppressed (< 0.5) by a state, and both are findings.

    **State space.**  Any (exclusive, overlapping, any topology); nothing is
    required of the space.  Frames outside the mask are ignored, not treated as
    "out of state".

    **Per-state masks.**  With ``per_state_masks=True`` each state ``s`` is compared
    only on the frames of mask ``"<space>:<s>"`` (and the analysis mask), written by
    the ``state_masks`` step or by ``rebin_time(mixed="state")``.  One state's
    boundaries then cost no other state any frames, and a state can have its own
    reference frames (A against B).  The circular-shift null keeps each state's mask
    fixed and shifts the activity, as it does the analysis mask.  A null that moves
    the labels (``bout_shuffle``) does not move these masks.

    Extras: ``n_in_state`` ``(n_states,)`` int, number of masked frames in each
    state (the ``n1`` of the Mann-Whitney statistic).  ``tied_pairs``
    ``(n_cells, n_states)``: the fraction of in-state/reference pairs whose values are
    equal.  Tied pairs count as half, which pulls AUROC toward 0.5 (most pairs are
    tied zeros for sparse events on single frames); information only.
    """

    name: ClassVar[str] = "auroc"
    extras_axes: ClassVar[dict[str, tuple[str | None, ...]]] = {
        "n_in_state": ("state",),
        "tied_pairs": ("cell", "state"),
    }
    level: ClassVar[Literal["cell", "population"]] = "cell"
    default_tail: ClassVar[Tail] = "two"
    default_plots: ClassVar[tuple[str, ...]] = ("tuning_heatmap", "shuffle_distribution")

    min_s: float = Field(
        1.0, gt=0, description="Minimum masked seconds in and out of a state; otherwise NaN."
    )
    min_frames: int | None = Field(
        None, ge=1, description="Minimum masked frames instead of min_s, when set."
    )
    per_state_masks: bool = Field(
        False,
        description="Compare each state only on its mask '<space>:<state>' (state_masks step).",
    )
    _state_masks: np.ndarray | None = PrivateAttr(None)

    def to_dict(self) -> dict:
        # Left out when unused, so specs (and their hashes) without it stay as they were.
        d = super().to_dict()
        if not self.per_state_masks:
            d.pop("per_state_masks", None)
        return d

    def configure(self, session: Session, target_name: str) -> None:
        if not self.per_state_masks:
            self._state_masks = None
            return
        space = session.states[target_name]
        keys = [f"{target_name}:{s}" for s in space.state_names]
        missing = [k for k in keys if k not in session.masks]
        if missing:
            raise KeyError(
                f"per_state_masks: masks {missing} missing; add a state_masks step "
                f"(or rebin_time with mixed='state') for {target_name!r}"
            )
        self._state_masks = np.stack([np.asarray(session.masks[k], bool) for k in keys], axis=1)

    def _state_mask(self, mask: np.ndarray, s: int) -> np.ndarray:
        """The frames state ``s`` is compared on: the analysis mask and its own mask."""
        sm = self._state_masks
        if sm is None:
            return mask
        if sm.shape[0] != mask.shape[0]:
            raise ValueError(f"per-state masks have {sm.shape[0]} frames, the data {mask.shape[0]}")
        return mask & sm[:, s]

    def _min_count(self, fs: float) -> float:
        return self.min_frames if self.min_frames is not None else self.min_s * fs

    def _counts(self, states: StateSpace, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        if self._state_masks is not None:
            pairs = [
                self._counts_cols(states.onehot[:, [s]], self._state_mask(mask, s))
                for s in range(states.n_states)
            ]
            return np.array([p[0][0] for p in pairs]), np.array([p[1][0] for p in pairs])
        return self._counts_cols(states.onehot, mask)

    @staticmethod
    def _counts_cols(onehot: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        n1 = onehot[mask].astype(np.float64).sum(axis=0)
        return n1, mask.sum() - n1

    def compute(
        self, activity: np.ndarray, states: StateSpace, mask: np.ndarray, fs: float
    ) -> np.ndarray:
        mask = np.asarray(mask, dtype=bool)
        if self._state_masks is None:
            return self._compute_cols(activity, states.onehot, mask, fs)
        return np.concatenate(
            [
                self._compute_cols(activity, states.onehot[:, [s]], self._state_mask(mask, s), fs)
                for s in range(states.n_states)
            ],
            axis=1,
        )

    def _compute_cols(
        self, activity: np.ndarray, onehot: np.ndarray, mask: np.ndarray, fs: float
    ) -> np.ndarray:
        x = np.asarray(activity, dtype=np.float64)[:, mask]
        m = onehot[mask].astype(np.float64)
        ranks = rankdata(x, axis=1)
        n1 = m.sum(axis=0)
        n0 = mask.sum() - n1
        return _auroc_from_rank_sums(ranks @ m, n1, n0, self._min_count(fs))

    def compute_shifted(
        self,
        activity: np.ndarray,
        states: StateSpace,
        mask: np.ndarray,
        fs: float,
        shifts: np.ndarray,
    ) -> np.ndarray | None:
        """AUROC for each circular shift, shape ``(n_shifts, n_cells, n_states)``.

        Shifts are applied over the full session before masking.  When
        ``mask.all()`` the rolled activity is a permutation of frames, so the
        ranks of the rolled data are the rolled ranks: ranking once and using
        :func:`shifted_sums` is exact.  Otherwise each shifted, masked series is
        handled by :func:`_masked_shifted_rank_sums` (dense ranks rolled, per-shift
        histogram + cumulative counts; exact with ties, no per-shift sorting).
        """
        mask = np.asarray(mask, dtype=bool)
        shifts = np.asarray(shifts, dtype=np.int64)
        if self._state_masks is None:
            return self._shifted_cols(activity, states.onehot, mask, fs, shifts)
        return np.concatenate(
            [
                self._shifted_cols(
                    activity, states.onehot[:, [s]], self._state_mask(mask, s), fs, shifts
                )
                for s in range(states.n_states)
            ],
            axis=2,
        )

    def _shifted_cols(
        self,
        activity: np.ndarray,
        onehot: np.ndarray,
        mask: np.ndarray,
        fs: float,
        shifts: np.ndarray,
    ) -> np.ndarray:
        x = np.asarray(activity, dtype=np.float64)
        n_cells, n_time = x.shape
        n1, n0 = self._counts_cols(onehot, mask)
        if mask.all():
            ranks = rankdata(x, axis=1)
            r1 = shifted_sums(ranks, (onehot & mask[:, None]).astype(np.float64), shifts)
        else:
            r1 = _masked_shifted_rank_sums(x, onehot[mask], mask, shifts)
        auc = _auroc_from_rank_sums(r1, n1, n0, self._min_count(fs))
        # Non-finite activity: ``compute`` returns NaN for a cell whose masked values
        # contain NaN/inf, so the null must too (the dense-rank fast path would rank
        # NaN highest).  Only cells with any non-finite sample need the per-shift check.
        bad = ~np.isfinite(x)
        for c in np.flatnonzero(bad.any(axis=1)):
            if mask.all():
                auc[:, c, :] = np.nan
                continue
            idx = np.flatnonzero(mask)
            for i, k in enumerate(shifts):
                if bad[c, (idx - int(k)) % n_time].any():
                    auc[i, c, :] = np.nan
        return auc

    def extras(
        self, activity: np.ndarray, states: StateSpace, mask: np.ndarray, fs: float
    ) -> dict[str, np.ndarray]:
        mask = np.asarray(mask, dtype=bool)
        n1, _ = self._counts(states, mask)
        x = np.asarray(activity, dtype=np.float64)
        tied = np.full((x.shape[0], states.n_states), np.nan)
        for s in range(states.n_states):
            ms = self._state_mask(mask, s)
            inside = np.asarray(states.onehot[:, s], bool)[ms]
            n_in, n_out = int(inside.sum()), int((~inside).sum())
            if n_in == 0 or n_out == 0:
                continue
            for c in range(x.shape[0]):
                _, inv = np.unique(x[c, ms], return_inverse=True)
                per_in = np.bincount(inv[inside], minlength=inv.max() + 1)
                per_out = np.bincount(inv[~inside], minlength=inv.max() + 1)
                tied[c, s] = float(per_in @ per_out) / (n_in * n_out)
        return {"n_in_state": n1.astype(np.int64), "tied_pairs": tied}


__all__ = ["AUROC"]
