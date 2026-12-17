"""Result containers: what analyses return and what plots/tables consume."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

import numpy as np
import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, model_validator

Tail = Literal["upper", "lower", "two"]


_SQRT_2_PI = float(np.sqrt(2 / np.pi))  # E|X - mean| / SD for a normal X


class ShuffleResult(BaseModel):
    """Observed metric values plus their null distribution (see ``ShuffleConfig.null``).

    All arrays share the metric's output shape ``S`` (e.g. ``(n_cells,)`` or
    ``(n_cells, n_states)``) except ``null`` and ``shifts``.  NaN in ``observed``
    gives NaN ``p_value`` and ``significant = False``.

    Attributes
    ----------
    observed : S float
        Metric on the unshifted data.
    null : (n_shuffles, *S) float | None
        Metric on each surrogate.  ``None`` when the test was run with
        ``ShuffleConfig(keep_null="none")`` (or the result was saved without
        it); ``p_value``, ``null_lo``/``null_hi``, ``null_median`` and
        ``null_mean`` are still stored.  Saved results reload it as float32.
    shifts : (n_shuffles,) int | None
        Frame offsets that were applied (``circular_shift`` only; ``None`` for
        other nulls).
    p_value : S float
        ``(count(null as-or-more-extreme than observed) + 1) / (n_valid + 1)``
        over the finite null draws, with "extreme" defined by ``tail``.  For
        ``tail == "two"`` it is ``2 * (smaller one-sided count + 1) / (n_valid + 1)``
        clipped to 1.  Floor: ``1 / (n_shuffles + 1)`` (two-tailed ``2 / (n_shuffles + 1)``).
    null_lo, null_hi : S float
        Percentiles of the null at ``alpha/2`` and ``1 - alpha/2`` (two-tailed)
        or at ``alpha``/``1 - alpha`` (one-tailed) -- the thresholds a value
        must cross to be called significant.
    significant : S bool
        ``p_value < alpha``; False where ``p_value`` is NaN.
    p_adj, significant_adj : S float, S bool, optional
        Adjusted p-values and ``p_adj < alpha`` under ``correction`` over
        ``correction_scope``; equal to the raw values when ``correction`` is
        ``"none"`` (``None`` only for results saved before this was added).
    alpha : float
        Significance level used.
    tail : {"upper", "lower", "two"}
        Tail that defined "extreme" (resolved from the metric when not given).
    n_shuffles : int
        Number of surrogates drawn.
    null_name : str, default "circular_shift"
        Registry name of the null that generated the surrogates.
    null_median, null_mean, null_std : S float | None
        Nan-median / nan-mean / nan-std (ddof=1) of the null draws (kept even
        when ``null`` is dropped).  ``null_std`` is None for results saved
        before it was added.
    null_info : dict
        Facts about the draw reported by the null (``Null.diagnostics``), e.g.
        acceptance rate and balance statistic of a covariate-matched shift.
        Empty for plain nulls.

    Derived
    -------
    :attr:`z_score` is ``(observed - null_mean) / null_std`` (NaN where the null
    is constant or missing): an effect size on a common scale across cells and
    metrics, independent of ``n_shuffles``.  :attr:`bias_corrected` is
    ``observed - null_mean``: the metric with its chance level removed (e.g.
    the Skaggs information bias; see ``plot_information_comparison``).
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    observed: np.ndarray = Field(..., description="Metric on the unshifted data, shape S.")
    null: np.ndarray | None = Field(
        ..., description="Null draws (n_shuffles, *S); None when keep_null='none'."
    )
    shifts: np.ndarray | None = Field(
        ..., description="Frame offsets applied (circular_shift only), else None."
    )
    p_value: np.ndarray = Field(..., description="Permutation p-value, shape S (NaN if undefined).")
    null_lo: np.ndarray = Field(
        ..., description="Lower null percentile (alpha or alpha/2), shape S."
    )
    null_hi: np.ndarray = Field(
        ..., description="Upper null percentile (1-alpha or 1-alpha/2), shape S."
    )
    significant: np.ndarray = Field(..., description="p_value < alpha (False where NaN), shape S.")
    p_adj: np.ndarray | None = Field(
        None,
        description="Multiplicity-adjusted p-value, shape S (equals p_value when correction='none').",
    )
    significant_adj: np.ndarray | None = Field(
        None, description="p_adj < alpha (False where NaN), shape S."
    )
    correction: str = Field(
        "none", description="Correction applied: none, bh, bonferroni, max_stat."
    )
    correction_scope: str = Field(
        "states", description="Family of the correction: states, cells or all."
    )
    correction_note: str = Field("", description="Non-empty when the correction was a no-op.")
    alpha: float = Field(..., description="Significance level.")
    tail: Tail = Field(..., description="Tail defining 'extreme': upper, lower or two.")
    n_shuffles: int = Field(..., description="Number of surrogates drawn.")
    null_name: str = Field("circular_shift", description="Registry name of the null used.")
    null_median: np.ndarray | None = Field(
        None, description="Nan-median of the null draws, shape S (kept when null is dropped)."
    )
    null_std: np.ndarray | None = Field(
        None, description="Nan-std (ddof=1) of the null draws, shape S (kept when null is dropped)."
    )
    null_info: dict[str, Any] = Field(
        default_factory=dict, description="Null.diagnostics() output: acceptance rate, balance, ..."
    )
    null_mean: np.ndarray | None = Field(
        None, description="Nan-mean of the null draws, shape S (kept when null is dropped)."
    )

    @property
    def z_score(self) -> np.ndarray:
        """``(observed - null_mean) / null_std``; NaN where undefined (see class docstring)."""
        obs = np.asarray(self.observed, float)
        if self.null_mean is None or self.null_std is None:
            return np.full(obs.shape, np.nan)
        sd = np.asarray(self.null_std, float)
        mean = np.asarray(self.null_mean, float)
        # a null that is constant up to summation-order noise (e.g. a state-mean metric
        # under within_state_shuffle) must give NaN, not a huge z
        floor = 1e-9 * np.maximum(np.maximum(np.abs(mean), np.abs(obs)), 1e-300)
        with np.errstate(divide="ignore", invalid="ignore"):
            z = (obs - mean) / sd
        return np.where(np.isfinite(sd) & (sd > floor), z, np.nan)

    @property
    def bias_corrected(self) -> np.ndarray:
        """``observed - null_mean``: the metric with its chance level removed."""
        obs = np.asarray(self.observed, float)
        if self.null_mean is None:
            return np.full(obs.shape, np.nan)
        return obs - np.asarray(self.null_mean, float)


class MetricResult(BaseModel):
    """One metric evaluated on one target of one session.

    Attributes
    ----------
    metric : str
        Registry name of the metric.
    target : str
        Name of the ``StateSpace`` (or continuous signal) it was computed on.
    target_kind : {"states", "signal"}, default "states"
        Whether ``target`` is a state space or a signal.
    level : {"cell", "population"}
        Whether the leading axis of ``values`` is cells.
    values : ndarray
        ``shuffle.observed`` when a shuffle was run, else the plain metric.
        Shape ``(n_cells,)``, ``(n_cells, n_states)`` or a population shape.
    shuffle : ShuffleResult | None
        Null-distribution test, or ``None`` if no shuffle was configured.
    params : dict
        ``metric.to_dict()`` for provenance.
    extras : dict[str, ndarray]
        Metric-specific side outputs (e.g. rate maps, per-half maps); keys are
        documented in each metric's docstring.
    cell_ids : list[str] | None
        Row labels for cell-level results.
    state_names : list[str] | None
        Column labels when the metric has a per-state axis (for ``glm_encoding``
        these are the regressor group names).
    name : str | None
        Unique analysis name within a pipeline run (``AnalysisSpec.name`` or
        ``"metric[target]"`` plus a ``#null`` / ``#n`` suffix when needed).
        Defaults to ``"metric[target]"``.
    provenance : dict
        How the result was produced; filled by ``Pipeline.run`` with keys
        ``cabana_version``, ``seed``, ``null``, ``n_shuffles``, ``alpha``,
        ``tail`` (None without a shuffle), ``masks`` (names listed in the spec),
        ``support_used`` (bool), ``n_frames_used``, ``fs``, ``activity_kind``,
        ``n_cells``, ``target_kind``, ``target_params`` (parameters of the
        transform that produced the target, or None), ``target_shape`` (grid
        shape of a grid-topology target, else None) and ``timestamp`` (ISO
        8601, UTC).  Empty for results built by hand.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    metric: str = Field(..., description="Registry name of the metric.")
    target: str = Field(..., description="Name of the state space or signal analysed.")
    target_kind: Literal["states", "signal"] = Field(
        "states", description="Whether the target is a state space or a signal."
    )
    level: Literal["cell", "population"] = Field(
        ..., description="'cell' if the leading axis of values is cells."
    )
    values: np.ndarray = Field(..., description="Observed metric values.")
    shuffle: ShuffleResult | None = Field(None, description="Null test; None if not run.")
    params: dict[str, Any] = Field(default_factory=dict, description="metric.to_dict().")
    extras: dict[str, np.ndarray] = Field(
        default_factory=dict, description="Metric-specific side outputs, keyed by name."
    )
    cell_ids: list[str] | None = Field(None, description="Row labels for cell-level results.")
    state_names: list[str] | None = Field(None, description="Column labels of the state axis.")
    name: str | None = Field(
        None, description="Unique analysis name; defaults to 'metric[target]'."
    )
    provenance: dict[str, Any] = Field(
        default_factory=dict, description="Version, seed, null, masks, frames used, timestamp, ..."
    )

    @model_validator(mode="after")
    def _check(self) -> MetricResult:
        if self.name is None:
            self.name = f"{self.metric}[{self.target}]"
        v = np.asarray(self.values)
        if self.level == "cell":
            if v.ndim == 0:
                raise ValueError("cell-level values must have a leading cell axis")
            if self.cell_ids is not None and len(self.cell_ids) != v.shape[0]:
                raise ValueError(
                    f"{self.name}: {len(self.cell_ids)} cell_ids but values has "
                    f"{v.shape[0]} rows (cells)"
                )
            if self.state_names is not None and v.ndim >= 2 and len(self.state_names) != v.shape[1]:
                raise ValueError(
                    f"{self.name}: {len(self.state_names)} state_names but values has "
                    f"{v.shape[1]} columns (states)"
                )
        elif self.state_names is not None and v.ndim >= 1 and len(self.state_names) != v.shape[0]:
            raise ValueError(
                f"{self.name}: {len(self.state_names)} state_names but values has "
                f"{v.shape[0]} entries along its first axis"
            )
        return self

    @property
    def corrected_magnitude(self) -> np.ndarray:
        """auROC only: ``(|AUC - null mean| - sqrt(2/pi) * null SD) / (1 - tied_pairs)``.

        A selectivity size that can be compared between groups whose event rates or
        bout counts differ.  ``|AUC - 0.5|`` cannot: tied pairs (mostly zero against zero
        for sparse events) pull it toward 0, and noise pushes ``|.|`` up when there is
        less data.  The first term removes the null's expected absolute deviation (for a
        normal null), the division rescales to untied pairs.  In the auROC parameter
        study, halving every rate with the same tuning lowered mean ``|AUC - 0.5|`` by
        40% and changed this by +1% (n.s.).  On a fluorescence trace, lower activity
        also lowers signal-to-noise, which no correction removes.  NaN for other
        metrics, without a shuffle, or where every pair is tied.
        """
        v = np.asarray(self.values, float)
        sh, tied = self.shuffle, self.extras.get("tied_pairs")
        if (
            self.metric != "auroc"
            or sh is None
            or sh.null_mean is None
            or sh.null_std is None
            or tied is None
        ):
            return np.full(v.shape, np.nan)
        tied = np.asarray(tied, float)
        dev = np.abs(v - np.asarray(sh.null_mean, float)) - _SQRT_2_PI * np.asarray(sh.null_std)
        with np.errstate(divide="ignore", invalid="ignore"):
            return np.where(tied < 1, dev / (1 - tied), np.nan)

    @property
    def modulation_index(self) -> np.ndarray:
        """PETH only: ``(R - B) / (R + B)`` of the event-averaged response and baseline means.

        The relative size of a response, in [-1, 1]; compare groups on it (relative change)
        beside ``value`` (absolute change), not on ``z`` or a studentized t, which also grow
        with the event rate and the number of bouts.  In the PETH parameter study, halving
        every rate with the same relative modulation lowered z by 28% and changed this by -7%
        (n.s.).  NaN for other metrics, on negative activity (traces) or without the extra.
        """
        v = np.asarray(self.values, float)
        mi = self.extras.get("modulation_index")
        if self.metric != "peth" or mi is None:
            return np.full(v.shape, np.nan)
        return np.asarray(mi, float).reshape(v.shape)

    @property
    def latency_s(self) -> np.ndarray:
        """PETH only: the null band's latency, kept only where the cell passes the test.

        The band's ``latency_s`` extra (first time the curve leaves the band, at least
        ``min_latency_bins`` bins) stays in the extras as a description.  Here it is NaN
        unless the cell is significant (``significant_adj`` when a correction ran), so an
        untuned cell gets a latency only when it is already a false positive.  In the PETH
        parameter study the band alone gave a latency to 15% of untuned cells.  The value
        is approximate: for responses starting 0.2 s after onset it was a median 0.35 s
        late, and it depends on the bin width.  NaN without a shuffle or a null band.
        """
        v = np.asarray(self.values, float)
        lat, sh = self.extras.get("latency_s"), self.shuffle
        if self.metric != "peth" or lat is None or sh is None:
            return np.full(v.shape, np.nan)
        sig = sh.significant_adj if sh.significant_adj is not None else sh.significant
        lat = np.asarray(lat, float).reshape(v.shape)
        return np.where(np.asarray(sig, bool).reshape(v.shape), lat, np.nan)

    def _tag(self) -> dict[str, Any]:
        sh = self.shuffle
        return {
            "metric": self.metric,
            "target": self.target,
            "analysis": self.name,
            "null": None if sh is None else sh.null_name,
            "n_shuffles": 0 if sh is None else sh.n_shuffles,
            "correction": "none" if sh is None else sh.correction,
        }

    def plot(self, session: Any = None, kind: str | None = None, **kw: Any) -> Any:
        """Draw a registered figure for this result (see ``cabana.plots.plot``).

        Parameters
        ----------
        session : Session, optional
            Needed by plots that read state spaces, signals or ground truth.
        kind : str, optional
            Registry name (``cabana.plots.available_plots()``); default is the first
            applicable entry of the metric's ``default_plots``.
        **kw
            Renderer keyword arguments (e.g. ``cells=[0, 3]``).

        Returns
        -------
        matplotlib.figure.Figure
        """
        from ._plots._registry import plot

        return plot(self, session, kind, **kw)

    def plots(self, session: Any = None) -> list[str]:
        """Registry names of the plots that apply to this result (``cabana.plots.plots_for``)."""
        from ._plots._registry import plots_for

        return plots_for(self, session)

    def state_index(self, state: int | str) -> int:
        """Column index of a state given by index or by name.

        Parameters
        ----------
        state : int or str
            A column index (returned unchanged) or a name in ``state_names``.

        Returns
        -------
        int
            Column index along the state axis of ``values``.

        Raises
        ------
        KeyError
            If ``state`` is a name that is not in ``state_names``.
        """
        if isinstance(state, str):
            names = self.state_names or []
            if state not in names:
                raise KeyError(f"state {state!r} not in state_names of {self.metric!r}: {names}")
            return names.index(state)
        return int(state)

    def to_dataframe(self) -> pd.DataFrame:
        """Tidy table with one row per (cell[, state]).

        Columns, in order: ``metric, target, cell, state, value, p_value,
        null_lo, null_hi, significant, p_adj, significant_adj, z, bias_corrected, analysis, null,
        n_shuffles, correction``.  ``z`` is :attr:`ShuffleResult.z_score` and
        ``bias_corrected`` is :attr:`ShuffleResult.bias_corrected` (value minus the null
        mean), both NaN without a shuffle; ``corrected_magnitude`` is
        :attr:`MetricResult.corrected_magnitude` (auROC only, else NaN), ``modulation_index``
        :attr:`MetricResult.modulation_index` and ``latency_s``
        :attr:`MetricResult.latency_s` (PETH only, else NaN).  Compare groups on ``bias_corrected``, not
        ``value``: information-type metrics rise with event count alone.  ``analysis``
        is the unique analysis name, ``null`` the null's name (None without a
        shuffle), ``n_shuffles`` 0 without a shuffle.  Without a shuffle
        ``p_value``, ``null_lo`` and ``null_hi`` are NaN and ``significant`` is
        False.  A cell-level 1-D result has ``state = None``; a 1-D population
        result gives one row per state with ``cell = None``; a 2-D population
        result gives one row with ``cell = state = None`` and the whole array in
        ``value``.

        Returns
        -------
        pandas.DataFrame
        """
        df = self._frame()
        lead = [
            "metric",
            "target",
            "cell",
            "state",
            "value",
            "p_value",
            "null_lo",
            "null_hi",
            "significant",
            "p_adj",
            "significant_adj",
            "z",
            "bias_corrected",
            "corrected_magnitude",
            "modulation_index",
            "latency_s",
            "analysis",
            "null",
            "n_shuffles",
            "correction",
        ]
        return df[lead]

    def _frame(self) -> pd.DataFrame:
        if self.level == "population":
            return self._population_frame()

        n_cells = self.values.shape[0]
        cells = self.cell_ids if self.cell_ids is not None else [str(i) for i in range(n_cells)]
        sh = self.shuffle

        def col(arr: np.ndarray | None, fill: Any) -> np.ndarray:
            if arr is None:
                return np.full(self.values.shape, fill)
            return arr

        p = col(None if sh is None else sh.p_value, np.nan)
        lo = col(None if sh is None else sh.null_lo, np.nan)
        hi = col(None if sh is None else sh.null_hi, np.nan)
        sig = col(None if sh is None else sh.significant, False)
        padj = col(None if sh is None or sh.p_adj is None else sh.p_adj, np.nan)
        if sh is not None and sh.p_adj is None:
            padj = p
        sigadj = col(
            None if sh is None or sh.significant_adj is None else sh.significant_adj, False
        )
        if sh is not None and sh.significant_adj is None:
            sigadj = sig
        z = col(None if sh is None else sh.z_score, np.nan)
        bc = col(None if sh is None else sh.bias_corrected, np.nan)
        cm = self.corrected_magnitude
        mi = self.modulation_index
        lat = self.latency_s

        if self.values.ndim == 1:
            return pd.DataFrame(
                {
                    **self._tag(),
                    "cell": cells,
                    "state": None,
                    "value": self.values,
                    "p_value": p,
                    "null_lo": lo,
                    "null_hi": hi,
                    "significant": sig.astype(bool),
                    "p_adj": padj,
                    "significant_adj": sigadj.astype(bool),
                    "z": z,
                    "bias_corrected": bc,
                    "corrected_magnitude": cm,
                    "modulation_index": mi,
                    "latency_s": lat,
                }
            )

        n_states = self.values.shape[1]
        snames = (
            self.state_names if self.state_names is not None else [str(i) for i in range(n_states)]
        )
        ci, si = np.meshgrid(np.arange(n_cells), np.arange(n_states), indexing="ij")
        return pd.DataFrame(
            {
                **self._tag(),
                "cell": np.asarray(cells, dtype=object)[ci.ravel()],
                "state": np.asarray(snames, dtype=object)[si.ravel()],
                "value": self.values.ravel(),
                "p_value": p.ravel(),
                "null_lo": lo.ravel(),
                "null_hi": hi.ravel(),
                "significant": sig.ravel().astype(bool),
                "p_adj": padj.ravel(),
                "significant_adj": sigadj.ravel().astype(bool),
                "z": z.ravel(),
                "bias_corrected": bc.ravel(),
                "corrected_magnitude": cm.ravel(),
                "modulation_index": mi.ravel(),
                "latency_s": lat.ravel(),
            }
        )

    def _population_frame(self) -> pd.DataFrame:
        """Per-state rows for a 1-D population result; one row holding the array otherwise."""
        sh = self.shuffle
        if self.values.ndim == 1:
            n = self.values.shape[0]
            names = self.state_names if self.state_names is not None else [str(i) for i in range(n)]
            nan = np.full(n, np.nan)
            return pd.DataFrame(
                {
                    **self._tag(),
                    "cell": None,
                    "state": names,
                    "value": self.values,
                    "p_value": nan if sh is None else sh.p_value,
                    "null_lo": nan if sh is None else sh.null_lo,
                    "null_hi": nan if sh is None else sh.null_hi,
                    "significant": np.zeros(n, bool) if sh is None else sh.significant.astype(bool),
                    "p_adj": nan if sh is None else (sh.p_value if sh.p_adj is None else sh.p_adj),
                    "significant_adj": np.zeros(n, bool)
                    if sh is None
                    else (
                        sh.significant if sh.significant_adj is None else sh.significant_adj
                    ).astype(bool),
                    "z": nan if sh is None else sh.z_score,
                    "bias_corrected": nan if sh is None else sh.bias_corrected,
                    "corrected_magnitude": nan,
                    "modulation_index": nan,
                    "latency_s": nan,
                }
            )
        return pd.DataFrame(
            [
                {
                    **self._tag(),
                    "cell": None,
                    "state": None,
                    "value": self.values,
                    "p_value": np.nan,
                    "null_lo": np.nan,
                    "null_hi": np.nan,
                    "significant": False,
                    "p_adj": np.nan,
                    "significant_adj": False,
                    "z": np.nan,
                    "bias_corrected": np.nan,
                    "corrected_magnitude": np.nan,
                    "modulation_index": np.nan,
                    "latency_s": np.nan,
                }
            ]
        )


class RunError(BaseModel):
    """An analysis that failed during a run with ``on_error="record"``."""

    analysis: str
    metric: str
    target: str
    error_type: str
    message: str
    traceback: str = ""


class RunWarning(BaseModel):
    """A warning raised while an analysis ran (``capture_warnings=True``)."""

    analysis: str
    category: str
    message: str
    count: int = 1  # times this (category, message) was raised during the analysis


class ResultSet(BaseModel):
    """All results from one pipeline run, in analysis order.

    Supports ``len``, iteration over ``MetricResult`` objects, ``rs["name"]`` and
    :meth:`get`.

    Attributes
    ----------
    results : list[MetricResult]
        The results; add with :meth:`add`.
    status : {"ok", "cancelled", "partial"}, default "ok"
        ``"cancelled"`` if the run was stopped by ``should_cancel`` (the results
        are those completed so far), ``"partial"`` if errors were recorded
        (``on_error="record"``), else ``"ok"``.
    errors : list[RunError]
        Analyses that failed and were skipped.
    warnings : list[RunWarning]
        Warnings captured per analysis (``RunContext.capture_warnings``).
    completed : list[str]
        Names of the analyses that finished, in order.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    results: list[MetricResult] = Field(
        default_factory=list, description="MetricResult objects in analysis order."
    )

    status: Literal["ok", "cancelled", "partial"] = "ok"
    errors: list[RunError] = Field(default_factory=list)
    warnings: list[RunWarning] = Field(default_factory=list)
    completed: list[str] = Field(default_factory=list)

    @property
    def cancelled(self) -> bool:
        """True if the run was cancelled before all analyses finished."""
        return self.status == "cancelled"

    def add(self, r: MetricResult) -> None:
        """Append a result."""
        self.results.append(r)

    def names(self) -> list[str]:
        """Analysis names of all results, in order.

        Returns
        -------
        list[str]
        """
        return [str(r.name) for r in self.results]

    def __getitem__(self, name: str) -> MetricResult:
        """Result by exact analysis name.

        Parameters
        ----------
        name : str
            Analysis name, e.g. ``"auroc[social]"`` (see :meth:`names`).

        Returns
        -------
        MetricResult

        Raises
        ------
        KeyError
            If no analysis has that name.
        """
        for r in self.results:
            if r.name == name:
                return r
        raise KeyError(f"no analysis named {name!r}; available: {self.names()}")

    def get(
        self,
        metric: str | None = None,
        target: str | None = None,
        *,
        name: str | None = None,
        null: str | None = None,
    ) -> MetricResult:
        """The single result matching the filters.

        ``name`` matches the analysis name exactly.  Otherwise results are
        filtered by ``metric``, ``target`` and ``null`` (the null's registry
        name).  Raises ``KeyError`` if nothing matches, or if several do (the
        message lists their names; pass ``name=...``).

        Parameters
        ----------
        metric : str, optional
            Metric registry name.
        target : str, optional
            State-space or signal name.
        name : str, optional
            Exact analysis name (takes precedence over the other filters).
        null : str, optional
            Name of the null of the result's shuffle; results without a shuffle
            never match when this is given.

        Returns
        -------
        MetricResult
        """
        if name is not None:
            return self[name]
        hits = [
            r
            for r in self.results
            if (metric is None or r.metric == metric)
            and (target is None or r.target == target)
            and (null is None or (r.shuffle is not None and r.shuffle.null_name == null))
        ]
        if not hits:
            raise KeyError(
                f"no result for metric={metric!r}, target={target!r}, null={null!r}; "
                f"available: {self.names()}"
            )
        if len(hits) > 1:
            raise KeyError(
                f"ambiguous: {len(hits)} results match metric={metric!r}, target={target!r}, "
                f"null={null!r}: {[r.name for r in hits]}; pass name=..."
            )
        return hits[0]

    def save(self, path: str | Path) -> None:
        """Write to a directory or ``.zip``: ``manifest.json`` plus one ``.npz`` per result.

        Parameters
        ----------
        path : str or Path
            A directory (created as needed) or a path ending in ``.zip``.  Null
            draws are stored as float32; ``params`` and ``provenance`` as JSON.
        """
        from ._io import save_results

        save_results(self, path)

    @classmethod
    def load(cls, path: str | Path) -> ResultSet:
        """Read a ``ResultSet`` written by :meth:`save` (null draws come back as float32).

        Parameters
        ----------
        path : str or Path
            Directory or ``.zip`` written by :meth:`save`.

        Returns
        -------
        ResultSet

        Raises
        ------
        FileNotFoundError
            If ``path`` is neither a directory nor a zip file.
        ValueError
            If it holds no ``manifest.json`` or is not a saved ``ResultSet``.
        """
        from ._io import load_results

        return load_results(path)

    @property
    def selections(self) -> list[dict[str, Any]]:
        """De-duplicated ``provenance["selections"]`` records across all results (JSON dicts)."""
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        for r in self.results:
            for s in r.provenance.get("selections") or []:
                key = json.dumps(s, sort_keys=True, default=str)
                if key not in seen:
                    seen.add(key)
                    out.append(s)
        return out

    def summary(self, **kw: Any) -> pd.DataFrame:
        """One row per analysis: cells tested, significant count and fraction, median z, null.

        See :func:`cabana.summarize` (``cabana._summary``) for the columns and options.
        """
        from ._summary import summarize

        return summarize(self, **kw)

    def plot_all(self, session: Any = None, **kw: Any) -> dict[str, Any]:
        """Every default plot of every result; see ``cabana.plots.plot_all``.

        ``out_dir=`` saves them (``<analysis>__<plot>.png``) and returns paths;
        otherwise returns open figures keyed ``"<analysis>/<plot>"``.
        """
        from ._plots._registry import plot_all

        return plot_all(self, session, **kw)

    def to_dataframe(self) -> pd.DataFrame:
        """Tidy table over cell-level results and per-state population results.

        Population matrices (2-D values such as population-vector overlap) are
        left out; fetch them with :meth:`get`.

        Returns
        -------
        pandas.DataFrame
            Concatenation of each result's :meth:`MetricResult.to_dataframe`
            (columns ``metric, target, cell, state, value, p_value, null_lo,
            null_hi, significant, p_adj, significant_adj, z, analysis, null, n_shuffles,
            correction``); an empty frame
            with those columns if nothing qualifies.
        """
        frames = [r.to_dataframe() for r in self.results if r.level == "cell" or r.values.ndim == 1]
        if not frames:
            return pd.DataFrame(
                columns=[
                    "metric",
                    "target",
                    "cell",
                    "state",
                    "value",
                    "p_value",
                    "null_lo",
                    "null_hi",
                    "significant",
                    "analysis",
                    "null",
                    "n_shuffles",
                    "p_adj",
                    "significant_adj",
                    "z",
                    "bias_corrected",
                    "corrected_magnitude",
                    "modulation_index",
                    "latency_s",
                    "correction",
                ]
            )
        return pd.concat(frames, ignore_index=True)

    def __iter__(self):
        return iter(self.results)

    def __len__(self) -> int:
        return len(self.results)


__all__ = ["MetricResult", "ResultSet", "ShuffleResult", "Tail"]
