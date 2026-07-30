"""Geometry handling for user-drawn / edited polygons (_synth_survey_geom).

This path serves scratch polygons, hand-edited parcels, bridge/cut results and
polygon-union merges — everything that bypasses process_survey(). It used to
skip simplification entirely, which made the editor's Simplify control a silent
no-op for all of those jobs.
"""

import math

import pytest
from shapely.geometry import Polygon

from flightmanager.config import HomeSafetyConfig, PolygonConfig
from flightmanager.geo.geometry import reproject_to_4326
from flightmanager.pipeline import _synth_survey_geom


def _noisy_polygon_4326():
    """A ~300 m circle sampled at 200 points — plenty of removable vertices."""
    import pyproj

    cx, cy = 300000.0, 6980000.0  # EPSG:3067, near Seinäjoki
    pts = [
        (
            cx + 150 * math.cos(2 * math.pi * i / 200),
            cy + 150 * math.sin(2 * math.pi * i / 200),
        )
        for i in range(200)
    ]
    assert pyproj  # imported for the CRS side effect in reproject_to_4326
    return reproject_to_4326(Polygon(pts))


def _synth(poly_4326, polygon_cfg):
    return _synth_survey_geom(
        poly_4326,
        0.0,
        [],  # no buildings -> no keep-out clipping
        HomeSafetyConfig(),
        None,
        0.0,
        polygon_cfg=polygon_cfg,
    )


class TestCustomPolygonSimplify:
    def test_fixed_tolerance_reduces_vertices(self):
        poly = _noisy_polygon_4326()
        raw = _synth(poly, None).survey_vertex_count
        simplified = _synth(
            poly, PolygonConfig(simplify_mode="fixed", simplify_tolerance_m=5.0)
        ).survey_vertex_count
        assert simplified < raw

    def test_larger_tolerance_removes_more(self):
        poly = _noisy_polygon_4326()
        counts = [
            _synth(
                poly, PolygonConfig(simplify_mode="fixed", simplify_tolerance_m=tol)
            ).survey_vertex_count
            for tol in (1.0, 5.0, 20.0)
        ]
        assert counts[0] > counts[1] > counts[2], counts

    def test_zero_tolerance_is_off(self):
        """simplify=0 must preserve the drawn shape exactly."""
        poly = _noisy_polygon_4326()
        raw = _synth(poly, None).survey_vertex_count
        off = _synth(
            poly, PolygonConfig(simplify_mode="fixed", simplify_tolerance_m=0.0)
        ).survey_vertex_count
        assert off == raw

    def test_auto_mode_respects_the_vertex_cap(self):
        poly = _noisy_polygon_4326()
        cfg = PolygonConfig(simplify_mode="auto", auto_simplify_max_vertices=15)
        assert _synth(poly, cfg).survey_vertex_count <= 15 + 1  # +1 closing vertex

    def test_omitting_the_config_leaves_the_polygon_untouched(self):
        poly = _noisy_polygon_4326()
        assert _synth(poly, None).survey_vertex_count == 201

    def test_survey_noise_is_removed_without_moving_the_area(self):
        """The real case: a field boundary carrying sub-metre survey noise.

        A circle is the pessimal shape for Douglas-Peucker (every vertex carries
        curvature, so a 5 m tolerance costs ~2.5% of the area). Field parcels are
        near-straight runs with a metre or two of noise, which is what the
        default 1 m tolerance exists to strip — that must be nearly free.
        """
        import pyproj

        assert pyproj
        cx, cy = 300000.0, 6980000.0
        jitter = [0.0, 0.6, -0.5, 0.4, -0.6, 0.3, -0.3, 0.5]  # deterministic, sub-metre
        pts = []
        for i in range(60):  # along a 300 m bottom edge
            pts.append((cx + i * 5, cy + jitter[i % len(jitter)]))
        for i in range(40):  # up the right edge
            pts.append((cx + 295 + jitter[i % len(jitter)], cy + i * 5))
        pts.append((cx, cy + 195))
        noisy = reproject_to_4326(Polygon(pts))

        raw = _synth(noisy, None)
        simp = _synth(
            noisy, PolygonConfig(simplify_mode="fixed", simplify_tolerance_m=1.0)
        )
        assert simp.survey_vertex_count < raw.survey_vertex_count / 2
        assert simp.final_area_ha == pytest.approx(raw.final_area_ha, rel=0.01)


class TestMergedSortOrder:
    """Slot assignment for a merged job among its sources' siblings."""

    @staticmethod
    def _params(*sort_orders):
        from pathlib import Path

        return [
            (Path(f"/tmp/j{i}"), {"sort_order": so}) for i, so in enumerate(sort_orders)
        ]

    def test_root_level_merge_gets_a_slot(self, tmp_path):
        """The regression: root jobs have folder None, and treating that as
        'no common folder' made every root merge land unrouted at the list end."""
        from flightmanager.web.routers.management import _merged_sort_order

        slot = _merged_sort_order(
            self._params(0, 1),
            tmp_path,
            "merged",
            same_folder=True,  # sources share the root folder
            delete_sources=False,
        )
        assert slot == 2  # right after the last source

    def test_deleting_sources_reuses_their_first_slot(self, tmp_path):
        from flightmanager.web.routers.management import _merged_sort_order

        slot = _merged_sort_order(
            self._params(4, 7),
            tmp_path,
            "merged",
            same_folder=True,
            delete_sources=True,
        )
        assert slot == 4

    def test_cross_folder_merge_stays_unrouted(self, tmp_path):
        from flightmanager.web.routers.management import _merged_sort_order

        assert (
            _merged_sort_order(
                self._params(0, 1),
                tmp_path,
                "merged",
                same_folder=False,
                delete_sources=False,
            )
            is None
        )

    def test_unrouted_sources_give_no_slot(self, tmp_path):
        from flightmanager.web.routers.management import _merged_sort_order

        assert (
            _merged_sort_order(
                self._params(None, None),
                tmp_path,
                "merged",
                same_folder=True,
                delete_sources=False,
            )
            is None
        )
