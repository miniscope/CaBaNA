"""Place-cell reporting cases for the CaLab fixture (see ``export_calab_fixture.py``).

Kept apart from the exporter, which is over 500 lines.  Uses the walk of
``place_session_case`` with a fixed list of circular shifts, so the port can
reproduce the null mean without the framework's random generator.
"""

from __future__ import annotations

import numpy as np

from cabana import InformationContent
from cabana._models import EVENT_KINDS


def place_reporting_case(place: dict, grid_states) -> dict:
    """Bias-corrected information, events and frames used, and the accepted kinds.

    ``place`` is ``place_session_case()``'s output; ``grid_states`` the exporter's helper.
    """
    activity = np.asarray(place["activity"], float)
    labels = np.asarray(place["labels"])
    moving = np.asarray(place["moving"], bool)
    fs, smooth = place["fs_hz"], 1.0
    states = grid_states(labels, place["nx"], place["ny"], topology=True)
    metric = InformationContent(smooth_sigma_bins=smooth)
    shifts = np.arange(200, labels.size - 200, 97)  # frames; deterministic
    observed = metric.compute(activity, states, moving, fs)
    null = metric.compute_shifted(activity, states, moving, fs, shifts)
    null_mean = np.nanmean(null, axis=0)
    extras = metric.extras(activity, states, moving, fs)
    return {
        "smooth_sigma_bins": smooth,
        "min_occupancy_s": metric.min_occupancy_s,
        "shifts": shifts.tolist(),
        "observed": observed.tolist(),
        "null_mean": null_mean.tolist(),
        "bias_corrected": (observed - null_mean).tolist(),
        "n_frames_used": int(extras["n_frames_used"]),
        "n_events_used": extras["n_events_used"].tolist(),
        "accepts_kinds": sorted(EVENT_KINDS),
    }
