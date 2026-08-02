"""Tests for the export-route filename composer (route-index-plan.md Part B)."""

from __future__ import annotations

import pytest

from flightmanager.storage.job_store import UnsafePathError, export_file_name


class TestExportFileName:
    def test_no_date_no_index_is_bare_name(self):
        assert export_file_name("Kannontie1") == "Kannontie1"

    def test_date_only(self):
        assert export_file_name("Kannontie1", date="20260718") == "20260718-Kannontie1"

    def test_index_only_padded(self):
        assert export_file_name("Kannontie1", index=3, pad=2) == "03-Kannontie1"

    def test_date_and_index(self):
        out = export_file_name("Kannontie1", date="20260718", index=3, pad=2)
        assert out == "20260718-03-Kannontie1"

    def test_three_digit_pad(self):
        out = export_file_name("field", date="20260718", index=7, pad=3)
        assert out == "20260718-007-field"

    def test_prefix_and_suffix(self):
        out = export_file_name("field", prefix="FARM_", suffix="_v2")
        assert out == "FARM_field_v2"

    def test_full_composition_order(self):
        out = export_file_name(
            "field", date="20260718", index=12, pad=2, prefix="p-", suffix="-s"
        )
        assert out == "20260718-12-p-field-s"

    def test_none_index_omits_nn_part(self):
        out = export_file_name("field", date="20260718", index=None)
        assert out == "20260718-field"

    @pytest.mark.parametrize("bad", ["a/b", "a\\b", "a\x00b"])
    def test_unsafe_prefix_rejected(self, bad):
        with pytest.raises(UnsafePathError):
            export_file_name("field", prefix=bad)

    @pytest.mark.parametrize("bad", ["a/b", "a\\b"])
    def test_unsafe_suffix_rejected(self, bad):
        with pytest.raises(UnsafePathError):
            export_file_name("field", suffix=bad)


# ── POST /api/export-route ────────────────────────────────────────────────────


from fastapi.testclient import TestClient  # noqa: E402

from flightmanager.config import load_config  # noqa: E402
from flightmanager.storage.job_store import save_params  # noqa: E402
from flightmanager.web.server import create_app  # noqa: E402


def _client(tmp_path):
    cfg = load_config("config.example.toml")
    cfg.output.output_dir = str(tmp_path)
    cfg.output.allow_local_fs = True
    return TestClient(create_app(cfg))


def _make_routable_job(output_dir, folder, name, sort_order, *, skipped=False):
    fdir = output_dir / folder
    fdir.mkdir(parents=True, exist_ok=True)
    (fdir / ".dkk-folder").write_text("", encoding="utf-8")
    job_dir = fdir / name
    job_dir.mkdir(parents=True, exist_ok=True)
    save_params(
        job_dir,
        {
            "job_name": name,
            "sort_order": sort_order,
            "skipped": skipped,
            "takeoff_point_4326": [25.0, 62.0],
        },
    )
    (job_dir / f"{name}.kmz").write_bytes(b"stub")
    return f"{folder}/{name}"


class TestExportRouteEndpoint:
    def test_filenames_use_global_route_index_with_gaps(self, tmp_path):
        # Jobs 0..4 (route_index 1..5); export only 3 and 12 (out of range on
        # purpose to prove no renumbering) — here just a middle subset (2 and 4).
        for i, n in enumerate(["a", "b", "c", "d", "e"]):
            _make_routable_job(tmp_path, "trip", n, i)
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={
                    "dest_dir": str(out_dir),
                    "paths": ["trip/b", "trip/d"],  # route_index 2 and 4
                    "prefix_date": "20260718",
                },
            )
            assert r.status_code == 200, r.text
            data = r.json()
            assert data["copied"] == 2
            assert data["excluded"] == {"skipped": 0, "no_takeoff": 0}
        assert (out_dir / "20260718-02-b.kmz").exists()
        assert (out_dir / "20260718-04-d.kmz").exists()

    def test_excludes_skipped_and_reports_count(self, tmp_path):
        _make_routable_job(tmp_path, "trip", "a", 0)
        _make_routable_job(tmp_path, "trip", "b", 1, skipped=True)
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={"dest_dir": str(out_dir), "paths": ["trip/a", "trip/b"]},
            )
            data = r.json()
            assert data["copied"] == 1
            assert data["excluded"]["skipped"] == 1

    def test_no_number_by_route_omits_nn(self, tmp_path):
        _make_routable_job(tmp_path, "trip", "a", 0)
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={
                    "dest_dir": str(out_dir),
                    "paths": ["trip/a"],
                    "number_by_route": False,
                },
            )
            assert r.status_code == 200, r.text
        assert (out_dir / "a.kmz").exists()

    def test_unrouted_selected_job_still_copied_no_number(self, tmp_path):
        # takeoff present, not skipped, but no sort_order -> route_index None.
        fdir = tmp_path / "trip"
        fdir.mkdir(parents=True)
        (fdir / ".dkk-folder").write_text("", encoding="utf-8")
        job_dir = fdir / "new"
        job_dir.mkdir()
        save_params(
            job_dir,
            {"job_name": "new", "takeoff_point_4326": [25.0, 62.0]},
        )
        (job_dir / "new.kmz").write_bytes(b"stub")
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={
                    "dest_dir": str(out_dir),
                    "paths": ["trip/new"],
                    "prefix_date": "20260718",
                },
            )
            data = r.json()
            assert data["copied"] == 1
            assert data["excluded"] == {"skipped": 0, "no_takeoff": 0}
        assert (out_dir / "20260718-new.kmz").exists()

    def test_three_digit_padding_when_folder_has_100_plus_routed(self, tmp_path):
        for i in range(101):
            _make_routable_job(tmp_path, "trip", f"j{i}", i)
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={"dest_dir": str(out_dir), "paths": ["trip/j0"]},
            )
            assert r.status_code == 200, r.text
        assert (out_dir / "001-j0.kmz").exists()

    def test_split_piece_suffix_preserved(self, tmp_path):
        fdir = tmp_path / "trip"
        fdir.mkdir(parents=True)
        (fdir / ".dkk-folder").write_text("", encoding="utf-8")
        job_dir = fdir / "big"
        job_dir.mkdir()
        save_params(
            job_dir,
            {
                "job_name": "big",
                "sort_order": 0,
                "takeoff_point_4326": [25.0, 62.0],
            },
        )
        (job_dir / "big.kmz").write_bytes(b"stub")
        (job_dir / "big-2.kmz").write_bytes(b"stub")
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            r = client.post(
                "/api/export-route",
                json={"dest_dir": str(out_dir), "paths": ["trip/big"]},
            )
            assert r.json()["copied"] == 2
        assert (out_dir / "01-big.kmz").exists()
        assert (out_dir / "01-big-2.kmz").exists()

    def test_homes_kml_follows_composed_name(self, tmp_path):
        fdir = tmp_path / "trip"
        fdir.mkdir(parents=True)
        (fdir / ".dkk-folder").write_text("", encoding="utf-8")
        job_dir = fdir / "a"
        job_dir.mkdir()
        save_params(
            job_dir,
            {"job_name": "a", "sort_order": 0, "takeoff_point_4326": [25.0, 62.0]},
        )
        (job_dir / "a.kmz").write_bytes(b"stub")
        (job_dir / "homes.kml").write_bytes(b"stub")
        out_dir = tmp_path / "out"
        with _client(tmp_path) as client:
            client.post(
                "/api/export-route",
                json={"dest_dir": str(out_dir), "paths": ["trip/a"]},
            )
        assert (out_dir / "01-a_homes.kml").exists()
