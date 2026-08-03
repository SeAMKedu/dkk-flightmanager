"""Jobs and group folders share one namespace under ``output_dir``.

Every name-collision message must name the *kind* of thing that is in the way
(a folder collision reported as "a job already exists" sends the user looking
for a job that isn't there), and creating a new job must refuse a name an
existing folder already holds instead of writing its files into that folder.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from flightmanager.config import load_config
from flightmanager.storage.job_store import (
    name_taken_message,
    occupant_kind,
    save_params,
)
from flightmanager.web.server import create_app


def _client(tmp_path):
    cfg = load_config("config.example.toml")
    cfg.output.output_dir = str(tmp_path)
    return TestClient(create_app(cfg))


def _make_job(output_dir, folder, name):
    if folder:
        fdir = output_dir / folder
        fdir.mkdir(parents=True, exist_ok=True)
        (fdir / ".dkk-folder").write_text("", encoding="utf-8")
        job_dir = fdir / name
    else:
        job_dir = output_dir / name
    job_dir.mkdir(parents=True, exist_ok=True)
    save_params(job_dir, {"job_name": name})
    return f"{folder}/{name}" if folder else name


def _make_folder(output_dir, name):
    fdir = output_dir / name
    fdir.mkdir(parents=True, exist_ok=True)
    (fdir / ".dkk-folder").write_text("", encoding="utf-8")
    return fdir


# ── occupant_kind / name_taken_message (pure) ─────────────────────────────────


class TestOccupantKind:
    def test_free_path(self, tmp_path):
        assert occupant_kind(tmp_path / "nothing") is None
        assert name_taken_message(tmp_path / "nothing", "nothing") is None

    def test_group_folder(self, tmp_path):
        _make_folder(tmp_path, "group")
        assert occupant_kind(tmp_path / "group") == "folder"
        assert "folder" in name_taken_message(tmp_path / "group", "group").lower()

    def test_job_dir(self, tmp_path):
        _make_job(tmp_path, None, "myjob")
        assert occupant_kind(tmp_path / "myjob") == "job"
        assert "job" in name_taken_message(tmp_path / "myjob", "myjob").lower()

    def test_plain_file(self, tmp_path):
        (tmp_path / "notes.txt").write_text("x", encoding="utf-8")
        assert occupant_kind(tmp_path / "notes.txt") == "file"

    def test_where_clause_is_used(self, tmp_path):
        _make_folder(tmp_path, "group")
        msg = name_taken_message(tmp_path / "group", "group", "in the target location")
        assert msg.endswith("in the target location")


# ── rename ────────────────────────────────────────────────────────────────────


class TestRenameCollision:
    def test_job_renamed_onto_folder_says_folder(self, tmp_path):
        c = _client(tmp_path)
        _make_job(tmp_path, None, "job-a")
        _make_folder(tmp_path, "group")
        r = c.patch("/api/jobs/job-a", json={"new_name": "group"})
        assert r.status_code == 409
        assert "folder" in r.json()["detail"].lower()
        assert (tmp_path / "job-a").is_dir()  # untouched

    def test_job_renamed_onto_job_says_job(self, tmp_path):
        c = _client(tmp_path)
        _make_job(tmp_path, None, "job-a")
        _make_job(tmp_path, None, "job-b")
        r = c.patch("/api/jobs/job-a", json={"new_name": "job-b"})
        assert r.status_code == 409
        assert "job" in r.json()["detail"].lower()

    def test_free_name_still_renames(self, tmp_path):
        c = _client(tmp_path)
        _make_job(tmp_path, None, "job-a")
        r = c.patch("/api/jobs/job-a", json={"new_name": "job-c"})
        assert r.status_code == 200
        assert (tmp_path / "job-c").is_dir()


# ── folder create / rename ────────────────────────────────────────────────────


class TestFolderCollision:
    def test_folder_created_over_job_says_job(self, tmp_path):
        c = _client(tmp_path)
        _make_job(tmp_path, None, "job-a")
        r = c.post("/api/folders", json={"name": "job-a"})
        assert r.status_code == 409
        assert "job" in r.json()["detail"].lower()

    def test_folder_renamed_onto_job_says_job(self, tmp_path):
        c = _client(tmp_path)
        _make_folder(tmp_path, "group")
        _make_job(tmp_path, None, "job-a")
        r = c.post("/api/folders/group/rename", json={"new_name": "job-a"})
        assert r.status_code == 409
        assert "job" in r.json()["detail"].lower()
        assert (tmp_path / "group").is_dir()


# ── move ──────────────────────────────────────────────────────────────────────


class TestMoveCollision:
    def test_move_onto_folder_says_folder(self, tmp_path):
        c = _client(tmp_path)
        # A job named "group" inside folder "src", and a folder "group" at root.
        _make_job(tmp_path, "src", "group")
        _make_folder(tmp_path, "group")
        r = c.post("/api/jobs/src/group/move", json={"folder": None})
        assert r.status_code == 409
        assert "folder" in r.json()["detail"].lower()


# ── new job (export) ──────────────────────────────────────────────────────────


class TestExportCollision:
    def test_new_job_named_after_folder_is_refused(self, tmp_path):
        c = _client(tmp_path)
        _make_folder(tmp_path, "group")
        r = c.post(
            "/api/export",
            json={"job_name": "group", "parcel_ids": ["5241087453"]},
        )
        assert r.status_code == 409
        assert "folder" in r.json()["detail"].lower()
        # The folder is untouched — no job files written into it.
        assert not (tmp_path / "group" / "manifest.json").exists()

    def test_new_job_named_after_file_is_refused(self, tmp_path):
        c = _client(tmp_path)
        (tmp_path / "notes").write_text("x", encoding="utf-8")
        r = c.post(
            "/api/export",
            json={"job_name": "notes", "parcel_ids": ["5241087453"]},
        )
        assert r.status_code == 409
        assert "file" in r.json()["detail"].lower()

    def test_resaving_an_existing_job_is_not_blocked(self, tmp_path, monkeypatch):
        """Overwrite-in-place is the normal Save path and must pass the check."""
        from flightmanager.web.routers import execution

        # Stub the pipeline dispatch: this asserts the collision gate, not the
        # export itself (which would need network + an MML key).
        monkeypatch.setattr(
            execution, "_run_sse_job", lambda label, work, **kw: {"job_id": "stub"}
        )
        c = _client(tmp_path)
        _make_job(tmp_path, None, "job-a")
        r = c.post(
            "/api/export",
            json={"job_name": "job-a", "parcel_ids": ["5241087453"]},
        )
        assert r.status_code == 200
        assert r.json()["job_id"] == "stub"
