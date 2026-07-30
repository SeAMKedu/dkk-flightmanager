"""Pick the highest flight height whose keep-out coverage loss stays in budget.

Why a *budget* and not an optimum: under the EU A2 1:1 rule the building
keep-out radius equals the flight height (floored at 30 m), while the camera's
across-track half-footprint grows far more slowly -- for an M3M at 60 m the
keep-out is 60 m but the half-footprint only 42 m, and the gap widens with
height.  The camera can therefore never see back into the ground the keep-out
just took away, so coverage loss is **monotone non-decreasing in height** and
"the height with the most coverage" is always simply the lowest one.  That
makes a pure optimum useless as a control; what a pilot actually wants is the
highest (fastest, fewest strips) height that still keeps the loss acceptable.

That monotonicity is also what makes the search cheap: a binary search finds
the exact 1 m boundary in ~7 probes instead of sweeping the whole range.

This module is pure -- it takes a ``loss_at(height) -> pct`` callable and knows
nothing about parcels, config or I/O.  ``pipeline.solve_auto_height`` supplies
the real probe, which runs the same ``_build_survey_geometry`` the preview uses
so the reported loss matches what the user sees afterwards.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field


@dataclass(frozen=True)
class HeightSolution:
    """Result of a height search.

    ``budget_met`` is False when even ``lo`` overruns the budget -- there is no
    acceptable height, so the lowest (best-coverage) one is returned and the
    caller should say so rather than pretend the answer is fine.
    """

    height_m: int
    area_lost_pct: float
    budget_pct: float
    budget_met: bool
    samples: list[tuple[int, float]] = field(default_factory=list)


def solve_max_height(
    loss_at: Callable[[int], float],
    *,
    lo: int,
    hi: int,
    budget_pct: float,
) -> HeightSolution:
    """Return the highest whole-metre height in ``[lo, hi]`` with loss <= budget.

    ``loss_at`` must be monotone non-decreasing (see the module docstring); it
    is called ~log2(hi - lo) times and every probe is recorded in ``samples``
    so the UI can show what was actually evaluated.
    """
    if hi < lo:
        raise ValueError(f"empty height range: lo={lo} hi={hi}")

    samples: list[tuple[int, float]] = []

    def probe(h: int) -> float:
        for got_h, got_v in samples:
            if got_h == h:  # binary search can revisit a bound
                return got_v
        v = loss_at(h)
        samples.append((h, v))
        return v

    hi_loss = probe(hi)
    if hi_loss <= budget_pct:
        return HeightSolution(hi, hi_loss, budget_pct, True, _sorted(samples))

    lo_loss = probe(lo)
    if lo_loss > budget_pct:
        # Nothing in range is acceptable. Hand back the lowest height, which is
        # the best coverage available, flagged so the caller can warn.
        return HeightSolution(lo, lo_loss, budget_pct, False, _sorted(samples))

    # Invariant: loss(lo) <= budget < loss(hi). Shrink to a 1 m bracket.
    best, best_loss = lo, lo_loss
    while hi - lo > 1:
        mid = (lo + hi) // 2
        mid_loss = probe(mid)
        if mid_loss <= budget_pct:
            lo, best, best_loss = mid, mid, mid_loss
        else:
            hi = mid
    return HeightSolution(best, best_loss, budget_pct, True, _sorted(samples))


def _sorted(samples: list[tuple[int, float]]) -> list[tuple[int, float]]:
    return sorted(samples, key=lambda s: s[0])
