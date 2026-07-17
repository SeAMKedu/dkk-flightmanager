"""Tests for folder rename and the strip_route_prefix pure helper.

``strip_route_prefix`` is kept for ``scripts/strip_route_prefixes.py`` — a
one-off cleanup tool for jobs named under the retired ``YYYYMMDD-NN-`` route-
rename convention (see route-index-plan.md Part C). The route-rename feature
itself (job renaming + its endpoint/MCP tool) has been replaced by export-time
filename prefixing (``POST /api/export-route``, see test_export_route.py).
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from flightmanager.config import load_config
from flightmanager.storage.job_store import save_params, strip_route_prefix
from flightmanager.web.server import create_app


def _client(tmp_path):
    cfg = load_config("config.example.toml")
    cfg.output.output_dir = str(tmp_path)
    return TestClient(create_app(cfg))


def _make_job(output_dir, folder, name, **params):
    """Create a job dir with a job_params.json and return its 'folder/name' path."""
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


# ── strip_route_prefix (shared pure helper) ───────────────────────────────────


class TestStripPrefix:
    def test_strips_two_digit_index(self):
        assert strip_route_prefix("20260608-01-myfarm") == "myfarm"

    def test_strips_three_digit_index(self):
        assert strip_route_prefix("20260608-001-bigfield") == "bigfield"

    def test_does_not_strip_one_digit_index(self):
        assert strip_route_prefix("20260608-1-name") == "20260608-1-name"

    def test_does_not_strip_non_date_prefix(self):
        assert strip_route_prefix("job-01-name") == "job-01-name"

    def test_does_not_strip_short_date(self):
        assert strip_route_prefix("2026060-01-name") == "2026060-01-name"

    def test_no_prefix_unchanged(self):
        assert strip_route_prefix("plainname") == "plainname"

    def test_preserves_hyphens_in_base(self):
        assert strip_route_prefix("20260608-03-my-field-name") == "my-field-name"


# ── POST /api/folders/{name}/rename ───────────────────────────────────────────


class TestRenameFolderEndpoint:
    def test_renames_folder_and_keeps_jobs(self, tmp_path):
        _make_job(tmp_path, "alpha", "field1", sort_order=0)
        with _client(tmp_path) as client:
            r = client.post("/api/folders/alpha/rename", json={"new_name": "beta"})
            assert r.status_code == 200, r.text
            assert r.json()["name"] == "beta"
        assert not (tmp_path / "alpha").exists()
        assert (tmp_path / "beta" / "field1" / "job_params.json").exists()
        assert (tmp_path / "beta" / ".dkk-folder").exists()

    def test_target_exists_409(self, tmp_path):
        _make_job(tmp_path, "alpha", "f1")
        _make_job(tmp_path, "beta", "f2")
        with _client(tmp_path) as client:
            r = client.post("/api/folders/alpha/rename", json={"new_name": "beta"})
            assert r.status_code == 409

    def test_missing_folder_404(self, tmp_path):
        with _client(tmp_path) as client:
            r = client.post("/api/folders/ghost/rename", json={"new_name": "beta"})
            assert r.status_code == 404

    def test_invalid_new_name_400(self, tmp_path):
        _make_job(tmp_path, "alpha", "f1")
        with _client(tmp_path) as client:
            r = client.post("/api/folders/alpha/rename", json={"new_name": "bad/name"})
            assert r.status_code == 400

    def test_traversal_new_name_rejected(self, tmp_path):
        _make_job(tmp_path, "alpha", "f1")
        with _client(tmp_path) as client:
            r = client.post("/api/folders/alpha/rename", json={"new_name": ".."})
            assert r.status_code == 400
        assert (tmp_path / "alpha").exists()
