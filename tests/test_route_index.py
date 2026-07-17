"""End-to-end tests for the unified route_index numbering (route-index-plan.md).

attach_route_index / apply_route_order / launch-site exclusion have focused unit
tests in test_job_store.py and test_launch_sites.py; this file covers the
PATCH /api/jobs/{path} un-skip slot-reopening behavior, which needs a live app.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from flightmanager.config import load_config
from flightmanager.storage.job_store import load_params, save_params
from flightmanager.web.server import create_app


def _client(tmp_path):
    cfg = load_config("config.example.toml")
    cfg.output.output_dir = str(tmp_path)
    return TestClient(create_app(cfg))


def _make_job(output_dir, folder, name, **params):
    if folder:
        fdir = output_dir / folder
        fdir.mkdir(parents=True, exist_ok=True)
        (fdir / ".dkk-folder").write_text("", encoding="utf-8")
        job_dir = fdir / name
    else:
        job_dir = output_dir / name
    job_dir.mkdir(parents=True, exist_ok=True)
    doc = {"job_name": name}
    doc.update(params)
    save_params(job_dir, doc)
    return f"{folder}/{name}" if folder else name


class TestUnskipReopensCollidingSlot:
    def test_collision_shifts_later_siblings(self, tmp_path):
        # "a" is skipped holding slot 0; a subsequent reorder assigned slot 0 to
        # "b" (apply_route_order leaves a skipped job's sort_order untouched).
        # Un-skipping "a" must not silently overwrite "b" — it should take the
        # next free slot and shift anything after it.
        a = _make_job(tmp_path, "trip", "a", sort_order=0, skipped=True)
        _make_job(tmp_path, "trip", "b", sort_order=0)
        _make_job(tmp_path, "trip", "c", sort_order=1)

        with _client(tmp_path) as client:
            r = client.patch(f"/api/jobs/{a}", json={"skipped": False})
            assert r.status_code == 200, r.text

        assert load_params(tmp_path / "trip" / "b").get("sort_order") == 0
        assert load_params(tmp_path / "trip" / "a").get("sort_order") == 1
        assert load_params(tmp_path / "trip" / "c").get("sort_order") == 2

    def test_no_collision_leaves_sort_order_untouched(self, tmp_path):
        a = _make_job(tmp_path, "trip", "a", sort_order=3, skipped=True)
        _make_job(tmp_path, "trip", "b", sort_order=0)

        with _client(tmp_path) as client:
            r = client.patch(f"/api/jobs/{a}", json={"skipped": False})
            assert r.status_code == 200, r.text

        assert load_params(tmp_path / "trip" / "a").get("sort_order") == 3
        assert load_params(tmp_path / "trip" / "a").get("skipped") is False

    def test_skip_then_unskip_without_collision_is_noop(self, tmp_path):
        a = _make_job(tmp_path, "trip", "a", sort_order=0)

        with _client(tmp_path) as client:
            client.patch(f"/api/jobs/{a}", json={"skipped": True})
            r = client.patch(f"/api/jobs/{a}", json={"skipped": False})
            assert r.status_code == 200, r.text

        assert load_params(tmp_path / "trip" / "a").get("sort_order") == 0


class TestScanJobsRouteIndexEndToEnd:
    """/api/jobs surfaces route_index computed by attach_route_index."""

    def test_list_endpoint_carries_route_index(self, tmp_path):
        _make_job(
            tmp_path,
            "trip",
            "a",
            sort_order=0,
            takeoff_point_4326=[25.0, 62.0],
        )
        _make_job(
            tmp_path,
            "trip",
            "b",
            sort_order=1,
            takeoff_point_4326=[25.1, 62.1],
            skipped=True,
        )
        with _client(tmp_path) as client:
            r = client.get("/api/jobs")
            assert r.status_code == 200
            groups = r.json()["groups"]
            jobs = {j["name"]: j for j in groups[0]["jobs"]}
            assert jobs["a"]["route_index"] == 1
            assert jobs["b"]["route_index"] is None  # skipped

    def test_geojson_endpoint_carries_route_index(self, tmp_path):
        _make_job(
            tmp_path,
            "trip",
            "a",
            sort_order=0,
            takeoff_point_4326=[25.0, 62.0],
            custom_polygon_4326={
                "type": "Polygon",
                "coordinates": [[[25, 62], [25.1, 62], [25.1, 62.1], [25, 62]]],
            },
        )
        with _client(tmp_path) as client:
            r = client.get("/api/jobs/geojson")
            assert r.status_code == 200
            props = r.json()["features"][0]["properties"]
            assert props["route_index"] == 1
