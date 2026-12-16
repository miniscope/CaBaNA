"""PETH reporting case for the CaLab fixture (see ``export_calab_fixture.py``).

Kept apart from the exporter, which is over 500 lines.  Seeded sparse events at 10 Hz with
an excited, a suppressed and an untuned cell: the PETH's per-cell difference and its
modulation index ``(R - B) / (R + B)`` of the event-averaged response and baseline means.
"""

from __future__ import annotations

import numpy as np

from cabana._metrics._events import PETH
from cabana._models import StateSpace


def modulation_index_case() -> dict:
    rng = np.random.default_rng(43)
    n, fs = 3000, 10.0
    onsets = np.cumsum(rng.integers(100, 160, size=30)) + 60
    onsets = onsets[onsets < n - 60]
    on = np.zeros(n, dtype=bool)
    for o in onsets:
        on[o : o + 20] = True
    states = StateSpace(name="x", onehot=on[:, None], state_names=["A"], exclusive=False,
                        kind="bouts")  # fmt: skip
    rate = np.full((3, n), 0.1)
    rate[1] = 0.5
    for o in onsets:
        rate[0, o + 2 : o + 12] = 0.6  # excited
        rate[1, o : o + 15] = 0.15  # suppressed
    act = rng.poisson(rate).astype(float)
    peth, mask = PETH(), np.ones(n, dtype=bool)
    extras = peth.extras(act, states, mask, fs)
    return {
        "fs_hz": fs,
        "activity": act.astype(int).tolist(),
        "onsets": peth.valid_onsets(states, mask, fs)[0].tolist(),
        "difference": peth.compute(act, states, mask, fs)[:, 0].tolist(),
        "modulation_index": extras["modulation_index"][:, 0].tolist(),
    }
