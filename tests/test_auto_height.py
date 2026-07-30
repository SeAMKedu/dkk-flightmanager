"""Tests for the auto-height solver (pure binary search over a loss curve)."""

import pytest

from flightmanager.geo.auto_height import HeightSolution, solve_max_height


def _counting(fn):
    """Wrap a loss function so the test can assert how often it was probed."""
    calls: list[int] = []

    def wrapped(h: int) -> float:
        calls.append(h)
        return fn(h)

    wrapped.calls = calls  # type: ignore[attr-defined]
    return wrapped


class TestSolveMaxHeight:
    def test_returns_hi_when_nothing_exceeds_budget(self):
        # No buildings in range: loss is 0 everywhere, so fly as high as allowed.
        sol = solve_max_height(lambda h: 0.0, lo=20, hi=120, budget_pct=30)
        assert sol.height_m == 120
        assert sol.area_lost_pct == 0.0
        assert sol.budget_met

    def test_finds_the_exact_boundary(self):
        # Loss crosses the budget between 79 and 80.
        def loss(h: int) -> float:
            return 0.0 if h < 80 else 50.0

        sol = solve_max_height(loss, lo=20, hi=120, budget_pct=30)
        assert sol.height_m == 79
        assert sol.budget_met

    def test_boundary_value_exactly_at_budget_is_allowed(self):
        # <= budget, not < budget: a height landing exactly on the limit passes.
        def loss(h: int) -> float:
            return 30.0 if h <= 90 else 31.0

        sol = solve_max_height(loss, lo=20, hi=120, budget_pct=30)
        assert sol.height_m == 90
        assert sol.area_lost_pct == pytest.approx(30.0)
        assert sol.budget_met

    def test_linear_curve_lands_on_the_last_acceptable_metre(self):
        # loss = h/4 %, budget 20% -> acceptable up to h = 80
        sol = solve_max_height(lambda h: h / 4, lo=20, hi=120, budget_pct=20)
        assert sol.height_m == 80
        assert sol.area_lost_pct == pytest.approx(20.0)

    def test_returns_lo_and_flags_when_no_height_is_acceptable(self):
        # A parcel wrapped in buildings: even the floor overruns the budget.
        sol = solve_max_height(lambda h: 60.0, lo=20, hi=120, budget_pct=30)
        assert sol.height_m == 20
        assert sol.area_lost_pct == pytest.approx(60.0)
        assert not sol.budget_met

    def test_single_height_range(self):
        sol = solve_max_height(lambda h: 1.0, lo=50, hi=50, budget_pct=30)
        assert sol.height_m == 50
        assert sol.budget_met

    def test_rejects_an_empty_range(self):
        with pytest.raises(ValueError, match="empty height range"):
            solve_max_height(lambda h: 0.0, lo=120, hi=20, budget_pct=30)

    def test_probe_count_is_logarithmic(self):
        # The whole point of exploiting monotonicity: ~log2(100) probes, not 100.
        # Each probe is a full geometry rebuild, so this is the cost that matters.
        loss = _counting(lambda h: 0.0 if h < 80 else 50.0)
        solve_max_height(loss, lo=20, hi=120, budget_pct=30)
        assert len(set(loss.calls)) <= 10

    def test_records_every_distinct_probe_sorted_by_height(self):
        sol = solve_max_height(lambda h: h / 4, lo=20, hi=120, budget_pct=20)
        heights = [h for h, _ in sol.samples]
        assert heights == sorted(heights)
        assert len(heights) == len(set(heights))
        assert sol.height_m in heights
        for h, v in sol.samples:
            assert v == pytest.approx(h / 4)

    def test_result_is_immutable(self):
        sol = solve_max_height(lambda h: 0.0, lo=20, hi=120, budget_pct=30)
        assert isinstance(sol, HeightSolution)
        with pytest.raises(Exception):
            sol.height_m = 60  # type: ignore[misc]

    def test_a2_shaped_curve(self):
        """Realistic A2 shape: flat below the 30 m floor, then rising."""

        def loss(h: int) -> float:
            buffer_m = max(30.0, float(h))
            return (buffer_m - 30.0) * 0.5  # loss grows with the keep-out radius

        sol = solve_max_height(loss, lo=20, hi=120, budget_pct=10)
        # buffer 50 m -> 10% loss, so 50 m is the highest acceptable height.
        assert sol.height_m == 50
        assert sol.area_lost_pct == pytest.approx(10.0)

    def test_a3_shaped_curve_is_flat_so_the_cap_wins(self):
        """A3 keep-out is a fixed config value, so height does not change loss."""
        sol = solve_max_height(lambda h: 4.0, lo=20, hi=120, budget_pct=30)
        assert sol.height_m == 120
        assert sol.area_lost_pct == pytest.approx(4.0)
