"""Filesystem helpers for job persistence.

Read/write job_params.json, thumbnail.svg, and scan the output directory tree.
No FastAPI or server-level globals — all functions are pure I/O, fully testable
in isolation.

Two files per job, deliberately separate:
  * ``job_params.json`` — **editable intent** (the recipe): inputs, requested
    drone/height/subcategory, polygon knobs, takeoff, colour, template settings.
    Web-UI-only. ``GET /api/jobs`` returns this raw so the editor can restore the form.
  * ``manifest.json`` — **immutable provenance** (the receipt): resolved stats, areas,
    battery, attributions, source-tile lineage, review flags. Written by ``export_job``
    itself, so CLI/Airflow jobs have only a manifest.

They are merged in exactly one place — ``_build_job_card()`` — which produces the
read-only summary used by job lists, the map view, and (via ``read_job_card``) the MCP
job-details tool. Nothing else reconciles the two files: the ``GET /api/jobs/{path}``
editor endpoint returns raw ``job_params`` (intent), and ``params_from_manifest`` only
*synthesises* intent for CLI jobs that have no job_params. Field precedence in the merge:
resolved provenance from the manifest wins for display (areas, drone, height, battery,
flags); ``job_params`` fills intent-only gaps (e.g. subcategory before a job is exported).

Field-ownership audit (2026-06): the split is clean — every ``job_params`` field is
editable intent, every ``manifest`` field is computed provenance. Values that appear in
both (``drone``, ``height``, ``subcategory``, parcel/property IDs) are deliberate
intent-vs-resolved pairs that *can* legitimately differ, not accidental duplication, so
none were moved. Safety flags (``flight_ready``/``needs_review``) live only in the manifest
and reach callers through the card.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


# ---------------------------------------------------------------------------
# Job params storage — single read/write surface
# ---------------------------------------------------------------------------

# Bump when the on-disk job_params.json shape changes in a way that needs
# migration.  v1: dropped the embedded ``last_preview_geojson`` blob in favour
# of a small ``survey_outline`` polygon (map view + instant first-paint).
SCHEMA_VERSION = 1

# Douglas-Peucker tolerance for the stored map-view outline, in degrees
# (~5 m at Finnish latitudes).  The outline is display-only; the exact survey
# geometry is always recomputed from inputs on preview/export.
_OUTLINE_SIMPLIFY_DEG = 0.00005


class JobParams(BaseModel):
    """Schema for a job's ``job_params.json``.

    ``extra="allow"`` keeps any forward/unknown keys on round-trip so older or
    newer writers don't lose data.  All fields are optional with defaults so
    partial dicts (merges, manifest reconstruction) validate cleanly.
    """

    model_config = ConfigDict(extra="allow")

    schema_version: int = SCHEMA_VERSION
    job_name: str | None = None
    saved_at: str | None = None
    inputs: dict = Field(default_factory=lambda: {"parcel_ids": [], "property_ids": []})
    flight: dict = Field(default_factory=dict)
    polygon: dict = Field(default_factory=dict)
    safety: dict = Field(default_factory=dict)
    template_settings: dict = Field(default_factory=dict)
    custom_polygon_4326: dict | None = None
    survey_outline: dict | None = (
        None  # simplified survey polygon for map view / instant paint
    )
    takeoff_point_4326: list | None = None
    color: str | None = None
    sort_order: int | None = None
    skipped: bool = False
    batch_created: bool = False
    merge_strategy: str | None = None


def write_json_atomic(path: Path, obj: Any) -> None:
    """Write *obj* as pretty JSON to *path* atomically (temp file → fsync → rename)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)  # atomic on POSIX/Windows
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def make_survey_outline(geom: dict | None) -> dict | None:
    """Simplify a GeoJSON geometry to a small display-only outline polygon."""
    if not geom:
        return None
    try:
        from shapely.geometry import mapping, shape

        g = shape(geom).simplify(_OUTLINE_SIMPLIFY_DEG, preserve_topology=True)
        if g.is_empty:
            return geom
        return dict(mapping(g))
    except Exception:
        return geom


def load_params(job_dir: Path) -> dict | None:
    """Read ``job_params.json`` from *job_dir*; return the dict or None."""
    p = job_dir / "job_params.json"
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def save_params(job_dir: Path, params: dict) -> None:
    """Write ``job_params.json`` atomically through the JobParams schema.

    Stamps ``schema_version``, drops the legacy ``last_preview_geojson`` blob,
    and derives ``survey_outline`` from the preview survey / custom polygon when
    a caller hasn't supplied one.
    """
    data = JobParams.model_validate(params).model_dump()
    legacy = data.pop("last_preview_geojson", None)
    data["schema_version"] = SCHEMA_VERSION
    if not data.get("survey_outline"):
        src = legacy.get("survey") if isinstance(legacy, dict) else None
        src = src or data.get("custom_polygon_4326")
        data["survey_outline"] = make_survey_outline(src)
    write_json_atomic(job_dir / "job_params.json", data)


def card_polygon(params: dict) -> dict | None:
    """Best display polygon for a job: custom polygon, else outline, else legacy survey."""
    return (
        params.get("custom_polygon_4326")
        or params.get("survey_outline")
        or (params.get("last_preview_geojson") or {}).get("survey")
    )


# ---------------------------------------------------------------------------
# Thumbnail
# ---------------------------------------------------------------------------


def make_thumbnail_svg(survey_geojson: dict | None) -> str | None:
    """Return a 64×64 SVG string from a GeoJSON Polygon/MultiPolygon geometry."""
    if survey_geojson is None:
        return None
    try:
        geom_type = survey_geojson.get("type", "")
        if geom_type == "Polygon":
            rings = [survey_geojson["coordinates"][0]]
        elif geom_type == "MultiPolygon":
            rings = [poly[0] for poly in survey_geojson["coordinates"]]
        else:
            return None

        all_lons = [c[0] for ring in rings for c in ring]
        all_lats = [c[1] for ring in rings for c in ring]
        lon_min, lon_max = min(all_lons), max(all_lons)
        lat_min, lat_max = min(all_lats), max(all_lats)
        lon_span = lon_max - lon_min or 1e-9
        lat_span = lat_max - lat_min or 1e-9
        size = 64
        pad = 4

        def to_svg(lon: float, lat: float) -> tuple[float, float]:
            x = pad + (lon - lon_min) / lon_span * (size - 2 * pad)
            y = pad + (1.0 - (lat - lat_min) / lat_span) * (size - 2 * pad)
            return x, y

        paths = []
        for ring in rings:
            pts = " ".join(
                f"{x:.1f},{y:.1f}" for c in ring for x, y in (to_svg(c[0], c[1]),)
            )
            paths.append(
                f'<polygon points="{pts}" fill="#3b82f6" fill-opacity="0.7"'
                f' stroke="#1d4ed8" stroke-width="1"/>'
            )

        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}"'
            f' width="{size}" height="{size}">'
            f'<rect width="{size}" height="{size}" fill="#f8fafc"/>'
            + "".join(paths)
            + "</svg>"
        )
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Directory introspection
# ---------------------------------------------------------------------------


def is_job_dir(d: Path) -> bool:
    """True if *d* contains job marker files (job_params.json or manifest.json)."""
    return (d / "job_params.json").exists() or (d / "manifest.json").exists()


def is_folder_dir(d: Path) -> bool:
    """True if *d* is a group folder (.dkk-folder marker or contains job subdirs)."""
    if (d / ".dkk-folder").exists():
        return True
    try:
        return any(
            sub.is_dir() and is_job_dir(sub) for sub in d.iterdir() if sub.is_dir()
        )
    except PermissionError:
        return False


def occupant_kind(path: Path) -> str | None:
    """What already occupies *path*: ``"folder"``, ``"job"``, ``"file"``, or None.

    Jobs and group folders share one namespace (a group folder is just another
    directory under ``output_dir``), so a name collision is often with the
    *other* kind of thing. Callers use this to say which — a bare "already
    exists" that names the wrong kind sends the user hunting for a job that
    isn't there.
    """
    if not path.exists():
        return None
    if not path.is_dir():
        return "file"
    return "folder" if is_folder_dir(path) else "job"


_OCCUPANT_LABEL = {"folder": "A folder", "job": "A job", "file": "A file"}


def name_taken_message(path: Path, name: str, where: str = "here") -> str | None:
    """Describe the collision at *path*, or None when the name is free."""
    kind = occupant_kind(path)
    if kind is None:
        return None
    return f"{_OCCUPANT_LABEL[kind]} named '{name}' already exists {where}"


class UnsafePathError(ValueError):
    """A user-supplied job/folder path segment is unsafe (a traversal attempt).

    The server maps this to HTTP 400 via a global exception handler, so call
    sites can validate untrusted segments without their own try/except.
    """


class JobStoreError(Exception):
    """A job-store operation could not complete. ``status`` maps to an HTTP code."""

    def __init__(self, message: str, status: int = 500):
        super().__init__(message)
        self.status = status


class JobRenameError(JobStoreError):
    """A job rename could not complete."""


def rename_job_dir(  # noqa: C901
    job_dir: Path, old_name: str, new_name: str, folder: str | None
) -> dict:
    """Rename a job directory and all name-prefixed files inside it (pure I/O).

    File renames are applied first with rollback, then manifest/params
    ``job_name`` is updated, then the directory itself is renamed (rolling the
    file renames back on failure). Returns ``{path, name, folder}``. Raises
    :class:`JobRenameError` on conflict (409) or OS failure (500).

    Shared by the web route (``_rename_job``) and the MCP route-rename tool so
    the rename mechanics live in one place.
    """
    new_dir = job_dir.parent / new_name
    taken = name_taken_message(new_dir, new_name, "in this location")
    if taken:
        raise JobRenameError(taken, status=409)

    renames: list[tuple[Path, Path]] = []
    for f in job_dir.iterdir():
        if f.name.startswith(f"{old_name}.") or f.name.startswith(f"{old_name}_"):
            suffix = f.name[len(old_name) :]
            renames.append((f, job_dir / f"{new_name}{suffix}"))

    done: list[tuple[Path, Path]] = []
    try:
        for src, dst in renames:
            src.rename(dst)
            done.append((src, dst))
    except OSError as exc:
        for src, dst in reversed(done):
            try:
                dst.rename(src)
            except OSError:
                pass
        raise JobRenameError(f"Rename failed mid-way, rolled back: {exc}")

    manifest_file = job_dir / "manifest.json"
    if manifest_file.exists():
        try:
            data = json.loads(manifest_file.read_text(encoding="utf-8"))
            if "job_name" in data:
                data["job_name"] = new_name
            manifest_file.write_text(
                json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        except Exception:
            pass
    params = load_params(job_dir)
    if params is not None:
        try:
            params["job_name"] = new_name
            save_params(job_dir, params)
        except Exception:
            pass

    try:
        job_dir.rename(new_dir)
    except OSError as exc:
        for src, dst in reversed(done):
            try:
                dst.rename(src)
            except OSError:
                pass
        raise JobRenameError(f"Directory rename failed, rolled back: {exc}")

    new_path = f"{folder}/{new_name}" if folder else new_name
    return {"path": new_path, "name": new_name, "folder": folder}


def ensure_folder_marker(folder_dir: Path) -> None:
    """Create *folder_dir* (if needed) and its ``.dkk-folder`` group marker."""
    folder_dir.mkdir(parents=True, exist_ok=True)
    marker = folder_dir / ".dkk-folder"
    if not marker.exists():
        marker.write_text("", encoding="utf-8")


def prune_empty_folder(folder_dir: Path) -> bool:
    """Remove a group folder that holds no jobs any more (dot-files ignored).

    Returns True when the folder was removed. Shared by every operation that
    can empty a folder (move, delete, merge) so the cleanup rule lives once.
    """
    import shutil

    if not folder_dir.is_dir():
        return False
    remaining = [d for d in folder_dir.iterdir() if not d.name.startswith(".")]
    if remaining:
        return False
    shutil.rmtree(folder_dir)
    return True


def move_job_dir(output_dir: Path, path: str, to_folder: str | None) -> dict:
    """Move a job to *to_folder* (``None`` = root); prunes an emptied source folder.

    Returns ``{path, name, folder}``. Raises :class:`JobStoreError` when the
    source is missing (404) or the destination name collides (409). Shared by
    the web move route and the MCP ``move_job`` tool.
    """
    folder, name, src_dir = resolve_job_dir(output_dir, path)
    if not src_dir.is_dir():
        raise JobStoreError(f"Job '{path}' not found", status=404)
    to_folder = to_folder or None
    if to_folder == folder:
        return {"path": path, "name": name, "folder": folder}
    if to_folder:
        dest_parent = resolve_folder_dir(output_dir, to_folder)
        ensure_folder_marker(dest_parent)
    else:
        dest_parent = output_dir
    dest_dir = dest_parent / name
    taken = name_taken_message(dest_dir, name, "in the target location")
    if taken:
        raise JobStoreError(taken, status=409)
    src_dir.rename(dest_dir)
    if folder:
        prune_empty_folder(output_dir / folder)
    new_path = f"{to_folder}/{name}" if to_folder else name
    return {"path": new_path, "name": name, "folder": to_folder}


def clone_job_dir(output_dir: Path, path: str) -> dict:
    """Clone a job into its own folder as ``<name>-copy`` (params + thumbnail only).

    CLI-only jobs (manifest, no params) clone via ``params_from_manifest``.
    Returns ``{path, name, folder}``. Raises :class:`JobStoreError` (404/500).
    """
    import shutil

    folder, name, src_dir = resolve_job_dir(output_dir, path)
    if not src_dir.is_dir():
        raise JobStoreError(f"Job '{path}' not found", status=404)
    params_path = src_dir / "job_params.json"
    manifest_path = src_dir / "manifest.json"
    if not params_path.exists() and not manifest_path.exists():
        raise JobStoreError(f"Job '{path}' has no data to clone", status=404)

    if params_path.exists():
        params = load_params(src_dir)
        if params is None:
            raise JobStoreError("Could not read job_params.json")
    else:
        try:
            src_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            params = params_from_manifest(name, src_manifest)
        except Exception as exc:
            raise JobStoreError(str(exc))

    parent_dir = src_dir.parent
    base = f"{name}-copy"
    clone_name = base
    counter = 2
    while (parent_dir / clone_name).exists():
        clone_name = f"{base}{counter}"
        counter += 1
    clone_dir = parent_dir / clone_name
    clone_dir.mkdir(parents=True, exist_ok=True)

    params["job_name"] = clone_name
    params["saved_at"] = datetime.now(timezone.utc).isoformat()
    save_params(clone_dir, params)
    thumb_src = src_dir / "thumbnail.svg"
    if thumb_src.exists():
        shutil.copy2(thumb_src, clone_dir / "thumbnail.svg")

    clone_path = f"{folder}/{clone_name}" if folder else clone_name
    return {"path": clone_path, "name": clone_name, "folder": folder}


def delete_job_dir(output_dir: Path, path: str) -> None:
    """Delete a job directory; prunes an emptied parent folder. 404 if missing."""
    import shutil

    folder, _name, job_dir = resolve_job_dir(output_dir, path)
    if not job_dir.is_dir():
        raise JobStoreError(f"Job '{path}' not found", status=404)
    shutil.rmtree(job_dir)
    if folder:
        prune_empty_folder(output_dir / folder)


def update_params_fields(output_dir: Path, path: str, updates: dict) -> dict:
    """Merge *updates* into a job's params (atomic write). 404 when no params.

    Returns the updated params dict.
    """
    _, _, job_dir = resolve_job_dir(output_dir, path)
    params = load_params(job_dir) if job_dir.is_dir() else None
    if params is None:
        raise JobStoreError(f"Job '{path}' not found", status=404)
    params.update(updates)
    save_params(job_dir, params)
    return params


def stored_export_args(params: dict) -> dict:
    """Flatten a job's stored ``job_params`` into export/override kwargs.

    The single reader of the params schema for recompute paths — keys match
    ``ExportRequest`` field names, so the web router can splat the dict into the
    model while the MCP re-export feeds the same values to
    ``apply_config_overrides``. Keep the defaults here in sync with the params
    writer (``_write_job_params``).
    """
    inputs = params.get("inputs", {})
    flight = params.get("flight", {})
    poly = params.get("polygon", {})
    safety = params.get("safety", {})
    return {
        "parcel_ids": inputs.get("parcel_ids") or [],
        "property_ids": inputs.get("property_ids") or [],
        "drone": flight.get("drone"),
        "height_m": flight.get("height_m"),
        "subcategory": flight.get("subcategory", "A3"),
        "route_angle_deg": flight.get("route_angle_deg"),
        "speed_ms": flight.get("speed_ms"),
        "offset_m": poly.get("offset_m") or 0.0,
        "simplify": poly.get("simplify", "auto"),
        "keepout": poly.get("keepout", True),
        "preview_radius_m": safety.get("preview_radius_m"),
        "custom_polygon": params.get("custom_polygon_4326"),
        "takeoff_point_4326": params.get("takeoff_point_4326"),
        "color": params.get("color"),
        "template_settings": params.get("template_settings") or {},
    }


def open_sort_order_slot(folder_dir: Path, after: int, exclude: set[str]) -> int:
    """Free the flight-order slot right after ``after`` in ``folder_dir``.

    Bumps every sibling job whose ``sort_order`` is greater than ``after`` by +1
    (so nothing collides) and returns ``after + 1`` — the slot the caller should
    assign to the job being inserted. Jobs in ``exclude`` (by directory name) and
    those without a ``sort_order`` are left untouched. Shared by clone/split/
    merge/un-skip (web) and the MCP un-skip.
    """
    for job_dir in folder_dir.iterdir():
        if (
            not job_dir.is_dir()
            or job_dir.name in exclude
            or job_dir.name.startswith(".")
        ):
            continue
        if not (job_dir / "job_params.json").exists():
            continue
        p = load_params(job_dir)
        if p is None:
            continue
        so = p.get("sort_order")
        if so is not None and so > after:
            p["sort_order"] = so + 1
            save_params(job_dir, p)
    return after + 1


def reopen_slot_if_colliding(job_dir: Path, data: dict) -> None:
    """Un-skipping a job can collide with a sibling holding the same sort_order —
    skipping leaves ``sort_order`` untouched (see ``apply_route_order``), so a
    reorder while the job was skipped may have handed its old slot to someone
    else. If that happened, keep the sibling's slot and re-open the one right
    after it for *data* (shifting later siblings), via the same primitive
    clone/split/merge use."""
    so = data.get("sort_order")
    if so is None:
        return
    parent = job_dir.parent
    for sib_dir in parent.iterdir():
        if not sib_dir.is_dir() or sib_dir == job_dir or sib_dir.name.startswith("."):
            continue
        if not (sib_dir / "job_params.json").exists():
            continue
        sib = load_params(sib_dir)
        if sib is not None and sib.get("sort_order") == so:
            data["sort_order"] = open_sort_order_slot(
                parent, so, exclude={job_dir.name}
            )
            return


def safe_path_segment(seg: str) -> str:
    """Validate one untrusted path segment (a folder or job name).

    Rejects empty strings, ``.``/``..``, path separators, and NUL bytes — the
    ingredients of a directory-traversal escape. Returns *seg* unchanged when
    safe; raises :class:`UnsafePathError` otherwise.
    """
    if not seg or seg in (".", "..") or "/" in seg or "\\" in seg or "\x00" in seg:
        raise UnsafePathError(f"unsafe path segment: {seg!r}")
    return seg


def safe_folder_name(name: str) -> str:
    """Validate a group-folder name: a safe path segment with no leading dot.

    Dot-directories are invisible to the job scanner, so a dot-named folder
    would swallow its jobs. Raises :class:`UnsafePathError` when invalid.
    """
    safe_path_segment(name)
    if name.startswith("."):
        raise UnsafePathError(f"unsafe folder name: {name!r}")
    return name


# A route-rename prefix is ``YYYYMMDD-NN-`` (2+ index digits). Mirrors the old
# client-side regex in bulk-ops.js so the convention now lives server-side.
_ROUTE_PREFIX_RE = re.compile(r"^\d{8}-\d{2,}-")


def strip_route_prefix(name: str) -> str:
    """Remove an existing ``YYYYMMDD-NN-`` route prefix so renames are idempotent."""
    return _ROUTE_PREFIX_RE.sub("", name)


def _sanitize_name_piece(s: str, label: str) -> str:
    """Validate an export filename fragment (prefix/suffix): no path separators/NUL."""
    if "/" in s or "\\" in s or "\x00" in s:
        raise UnsafePathError(f"unsafe {label}: {s!r}")
    return s


def export_file_name(
    name: str,
    *,
    date: str | None = None,
    index: int | None = None,
    pad: int = 2,
    prefix: str = "",
    suffix: str = "",
) -> str:
    """Compose an export-route filename base: ``[date-][NN-][prefix]name[suffix]``.

    Used by ``POST /api/export-route`` to stamp flight-order filenames onto
    *copies* without touching the job's own name/directory — the export
    dialog's replacement for the old on-disk route-rename convention. *index*
    is the job's global ``route_index`` (1-based); pass ``None`` for an
    unrouted-but-selected job to omit the ``NN-`` part (digits sort before
    letters, so it lands after the numbered files rather than getting an
    invented number).
    """
    prefix = _sanitize_name_piece(prefix or "", "export prefix")
    suffix = _sanitize_name_piece(suffix or "", "export suffix")
    head = ""
    if date:
        head += f"{date}-"
    if index is not None:
        head += f"{str(index).zfill(pad)}-"
    return f"{head}{prefix}{name}{suffix}"


def apply_route_order(output_dir: Path, paths: list[str]) -> tuple[str | None, int]:
    """Assign flight order ``0..n-1`` to *paths* and clear every other non-skipped sibling.

    *paths* is the ordered flight sequence; each listed job gets its 1-based index
    (0-based ``sort_order``) and any sibling in the same folder that is **not**
    listed has its ``sort_order`` cleared to ``None`` — *unless* it's skipped, in
    which case its ``sort_order`` is left untouched (skipping a job shouldn't
    forget its place in line; un-skipping later reopens a slot near it rather than
    landing unrouted). All paths must live in one folder (sort_order is per-folder)
    — a mismatch raises :class:`ValueError`, which callers map to their own error shape.

    Returns ``(folder, ordered_count)``. An empty *paths* is a no-op → ``(None, 0)``.
    Shared by the HTTP ``reorder_jobs`` endpoint and the MCP ``reorder_route`` tool.
    """
    if not paths:
        return None, 0

    folder0, _, _ = resolve_job_dir(output_dir, paths[0])
    for p in paths[1:]:
        f, _, _ = resolve_job_dir(output_dir, p)
        if f != folder0:
            raise ValueError("All paths must be in the same folder")

    parent = output_dir / folder0 if folder0 else output_dir
    ordered = {p: i for i, p in enumerate(paths)}
    try:
        siblings = [d for d in parent.iterdir() if d.is_dir()]
    except (FileNotFoundError, PermissionError):
        siblings = []

    for job_dir in siblings:
        data = load_params(job_dir)
        if data is None:
            continue
        job_path = f"{folder0}/{job_dir.name}" if folder0 else job_dir.name
        if job_path not in ordered and data.get("skipped"):
            continue  # skipped and unlisted: keep its slot, don't clear it
        new_so = ordered.get(job_path)  # None when the job is not in the list
        if data.get("sort_order") != new_so:
            data["sort_order"] = new_so
            save_params(job_dir, data)

    return folder0, len(paths)


def _require_within(base: Path, target: Path) -> None:
    """Belt-and-braces: ensure *target* stays inside *base* after resolution."""
    base_r = base.resolve()
    target_r = target.resolve()
    if target_r != base_r and not target_r.is_relative_to(base_r):
        raise UnsafePathError(f"path escapes output directory: {target}")


def resolve_folder_dir(output_dir: Path, folder: str | None) -> Path:
    """Resolve a (possibly ``None``) group-folder name to a directory, safely.

    ``None``/empty → *output_dir* (the root). Otherwise the single segment is
    validated and confirmed to stay within *output_dir*.
    """
    if not folder:
        return output_dir
    safe_path_segment(folder)
    folder_dir = output_dir / folder
    _require_within(output_dir, folder_dir)
    return folder_dir


def resolve_job_dir(output_dir: Path, path: str) -> tuple[str | None, str, Path]:
    """Split *path* (``name`` or ``folder/name``) into ``(folder, name, directory)``.

    Every segment is validated against directory traversal (raises
    :class:`UnsafePathError` → HTTP 400). This is the single choke point for all
    ``{path:path}`` job routes, so hardening it covers the whole job API surface.
    """
    parts = path.strip("/").split("/", 1)
    if len(parts) == 2:
        folder, name = parts
        safe_path_segment(folder)
        safe_path_segment(name)
        job_dir = output_dir / folder / name
        _require_within(output_dir, job_dir)
        return folder, name, job_dir
    name = parts[0]
    safe_path_segment(name)
    job_dir = output_dir / name
    _require_within(output_dir, job_dir)
    return None, name, job_dir


def best_polygon(job_dir: Path) -> dict | None:
    """Return the best available GeoJSON polygon for a job directory."""
    params = load_params(job_dir)
    return card_polygon(params) if params else None


# ---------------------------------------------------------------------------
# Job card / list scanning
# ---------------------------------------------------------------------------


# Per-job card cache, keyed by (job_dir, with_polygon).  Invalidated by an
# mtime/size signature of the source files so a saved job is re-parsed but
# untouched siblings are served from memory.  This is what makes returning to
# the map view fast when the output dir holds many large job_params.json files.
_CARD_CACHE: dict[tuple[str, bool], tuple[tuple, dict]] = {}


def _card_signature(job_dir: Path) -> tuple:
    """Cheap (mtime, size) signature of a job's source files for cache keying."""
    sig = []
    for fn in ("job_params.json", "manifest.json", "thumbnail.svg"):
        try:
            stt = (job_dir / fn).stat()
            sig.append((stt.st_mtime_ns, stt.st_size))
        except OSError:
            sig.append(None)
    sig.append(any(job_dir.glob("*.kmz")))
    return tuple(sig)


def read_job_card(
    job_dir: Path, folder: str | None = None, with_polygon: bool = False
) -> dict:
    """Build a summary card dict for one job directory.

    Results are cached per job and invalidated when any source file's
    (mtime, size) changes.  Set *with_polygon* to also embed the job's best
    GeoJSON polygon under ``_geometry`` (used by the map-view endpoint so it
    need not parse ``job_params.json`` a second time via ``best_polygon``).
    """
    key = (str(job_dir), with_polygon)
    sig = _card_signature(job_dir)
    cached = _CARD_CACHE.get(key)
    if cached is not None and cached[0] == sig:
        # Return a shallow copy: callers (e.g. _adjust_sibling_area_lost)
        # mutate the card in place, which must not poison the cache.
        return dict(cached[1])
    card = _build_job_card(job_dir, folder, with_polygon)
    _CARD_CACHE[key] = (sig, card)
    return dict(card)


def _battery_summary(bat: dict) -> dict:
    """Flatten a manifest ``battery`` block to card fields, regardless of its shape.

    Single-piece jobs store the stats at top level; multi-piece (split) jobs store a
    ``pieces`` list. Returns ``{flight_time_min, photo_count, over_one_battery,
    battery_count}`` with ``None``/falsey defaults when no battery data is present.
    """
    if "estimated_flight_time_min" in bat:
        over = bat.get("over_one_battery", False)
        return {
            "flight_time_min": bat["estimated_flight_time_min"],
            "photo_count": bat.get("estimated_photo_count"),
            "over_one_battery": over,
            "battery_count": 2 if over else 1,
        }
    if "pieces" in bat:
        pieces = bat["pieces"]
        return {
            "flight_time_min": sum(
                p.get("estimated_flight_time_min", 0) for p in pieces
            ),
            "photo_count": sum(p.get("estimated_photo_count", 0) for p in pieces),
            "over_one_battery": bat.get("over_any_battery", False),
            "battery_count": sum(
                2 if p.get("over_one_battery", False) else 1 for p in pieces
            ),
        }
    return {
        "flight_time_min": None,
        "photo_count": None,
        "over_one_battery": False,
        "battery_count": None,
    }


def _build_job_card(job_dir: Path, folder: str | None, with_polygon: bool) -> dict:
    """Parse a job directory into a summary card dict (uncached)."""
    name = job_dir.name
    path = f"{folder}/{name}" if folder else name
    manifest_path = job_dir / "manifest.json"
    params_path = job_dir / "job_params.json"
    thumb_path = job_dir / "thumbnail.svg"

    if not manifest_path.exists() and not params_path.exists():
        card = {
            "name": name,
            "folder": folder,
            "path": path,
            "status": "failed",
            "saved_at": None,
            "modified_at": datetime.fromtimestamp(
                job_dir.stat().st_mtime, tz=timezone.utc
            ).isoformat(),
            "untouched": False,
            "color": None,
        }
        if with_polygon:
            card["_geometry"] = None
        return card

    manifest: dict = {}
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            pass

    params: dict = {}
    if params_path.exists():
        try:
            params = json.loads(params_path.read_text(encoding="utf-8"))
        except Exception:
            pass

    thumbnail_svg = None
    if thumb_path.exists():
        try:
            thumbnail_svg = thumb_path.read_text(encoding="utf-8")
        except Exception:
            pass

    has_kmz = any(job_dir.glob("*.kmz"))
    batch_created = params.get("batch_created", False)
    untouched = bool(batch_created and not has_kmz)

    g = manifest.get("geometry", {})
    f = manifest.get("flight", {})
    bat = _battery_summary(manifest.get("battery") or {})
    safety = manifest.get("home_safety", {})

    inputs = params.get("inputs", {})
    card = {
        "name": name,
        "folder": folder,
        "path": path,
        "status": "ok",
        "saved_at": params.get("saved_at"),
        "run_at": manifest.get("run_timestamp"),
        "area_ha": g.get("final_area_ha"),
        "original_area_ha": g.get("original_area_ha"),
        "area_lost_pct": g.get("area_lost_pct"),
        "coverage_area_ha": g.get("coverage_area_ha"),
        "parcel_covered_ha": g.get("parcel_covered_ha"),
        "parcel_coverage_pct": g.get("parcel_coverage_pct"),
        "parcel_ids": inputs.get("parcel_ids") or [],
        "property_ids": inputs.get("property_ids") or [],
        # Subcategory: prefer the manifest's resolved value (provenance), fall back to
        # the job_params intent (flight.subcategory) for not-yet-exported jobs.
        "subcategory": safety.get("operating_subcategory")
        or (params.get("flight") or {}).get("subcategory"),
        "vertex_count": g.get("survey_vertex_count"),
        "drone": f.get("drone"),
        "drone_label": f.get("drone_label"),
        "height_m": f.get("derived_height_m"),
        "waypoint_mode": f.get("waypoint_mode", False),
        "adv_min_height_m": (params.get("template_settings") or {}).get(
            "adv_min_height_m"
        ),
        "adv_max_height_m": (params.get("template_settings") or {}).get(
            "adv_max_height_m"
        ),
        "strip_speed_ms": f.get("strip_speed_ms"),
        "flight_time_min": bat["flight_time_min"],
        "photo_count": bat["photo_count"],
        "over_one_battery": bat["over_one_battery"],
        "battery_count": bat["battery_count"],
        "flight_ready": manifest.get("flight_ready"),
        "needs_review": manifest.get("needs_review"),
        "untouched": untouched,
        "color": params.get("color"),
        "thumbnail_svg": thumbnail_svg,
        "sort_order": params.get("sort_order"),
        "takeoff_point_4326": params.get("takeoff_point_4326"),
        "skipped": params.get("skipped", False),
    }
    if with_polygon:
        card["_geometry"] = card_polygon(params)
    return card


def attach_route_index(cards: list[dict]) -> None:
    """Set a 1-based ``route_index`` on each card in place — the single ranking
    used by every flight-order display (list badge, map tooltip, launch sites,
    PDF, battery timeline).

    Eligible cards (a takeoff point, not skipped, an explicit ``sort_order``)
    are ranked by ``(sort_order, name)`` — the tie-break keeps the rank stable
    when two jobs somehow share a slot. Every other card gets ``route_index:
    None`` (unrouted, skipped, or no takeoff) so consumers can filter on it
    directly instead of re-deriving eligibility from sort_order/skipped/takeoff.
    """
    for c in cards:
        c["route_index"] = None
    eligible = [
        c
        for c in cards
        if c.get("takeoff_point_4326")
        and not c.get("skipped")
        and c.get("sort_order") is not None
    ]
    eligible.sort(
        key=lambda c: (c["sort_order"], c.get("name") or c.get("job_name") or "")
    )
    for i, c in enumerate(eligible, start=1):
        c["route_index"] = i


def route_indices(output_dir: Path, paths: list[str]) -> dict[str, int | None]:
    """Look up ``route_index`` for a set of job paths by scanning their folders.

    Used by callers (PDF report generation) that build a card subset from an
    arbitrary path list rather than a full :func:`scan_jobs` pass, but still need
    the *global* rank within each job's folder — not a rank recomputed over just
    the subset, which would renumber a partial selection and desync from the map/list.
    """
    wanted = set(paths)
    folders_needed = {resolve_job_dir(output_dir, p)[0] for p in paths}
    result: dict[str, int | None] = {}
    for group in scan_jobs(output_dir):
        if group["name"] not in folders_needed:
            continue
        for card in group["jobs"]:
            if card["path"] in wanted:
                result[card["path"]] = card.get("route_index")
    return result


def _tier_sort_key(j: dict) -> tuple:
    """Four-tier sort key for job lists.

    Tier 0 — explicit sort_order (numbered, drag-ordered)
    Tier 1 — ready, no sort_order (has takeoff point, awaiting ordering)
    Tier 2 — exported (has run_at or flight_ready field), no takeoff point
    Tier 3 — untouched batch skeletons
    Within each tier: saved_at / modified_at ascending (oldest first keeps list stable).

    An explicit sort_order alone earns tier 0, without requiring a takeoff point.
    A freshly merged job is exactly that case: /api/merge assigns it a slot and
    shifts its later siblings to make room, but it has no takeoff until it is
    saved, so requiring one sent it to the bottom of the list — the merge opened
    a slot the sort then ignored. It still gets no route_index (attach_route_index
    needs a takeoff), so it sits between its sources unnumbered until saved,
    without consuming a number from them.
    """
    has_takeoff = j.get("takeoff_point_4326") is not None
    so = j.get("sort_order")
    untouched = j.get("untouched", False)
    ts = j.get("saved_at") or j.get("run_at") or j.get("modified_at") or ""

    if so is not None:
        return (0, so, ts)
    if has_takeoff:
        return (1, 0, ts)
    if not untouched:
        return (2, 0, ts)
    return (3, 0, ts)


def _adjust_sibling_area_lost(groups: list[dict]) -> None:
    """Fix area_lost_pct and parcel_coverage_pct for split jobs sharing parcel IDs.

    Each split job retains the full original parcel but only covers a portion of
    it, making each one look like it lost most of the area (and imaged only a
    fraction of the parcel).  Group siblings by
    (frozenset(parcel_ids), frozenset(property_ids)) and recalculate using the
    combined flight area / combined imaged area of the whole group against the
    shared original area.
    """
    from collections import defaultdict

    all_cards: list[dict] = []
    for group in groups:
        all_cards.extend(group["jobs"])

    key_to_cards: dict[tuple, list] = defaultdict(list)
    for card in all_cards:
        pids = frozenset(card.get("parcel_ids") or [])
        prids = frozenset(card.get("property_ids") or [])
        if not pids and not prids:
            continue
        key_to_cards[(pids, prids)].append(card)

    for cards in key_to_cards.values():
        if len(cards) < 2:
            continue

        originals = [
            c["original_area_ha"]
            for c in cards
            if c.get("original_area_ha") is not None
        ]
        if not originals:
            continue
        original_ha = max(originals)
        if original_ha <= 0:
            continue

        combined_ha = sum(c["area_ha"] for c in cards if c.get("area_ha") is not None)
        combined_lost_pct = round(
            max(0.0, (original_ha - combined_ha) / original_ha * 100), 2
        )

        # Combined camera coverage: sum each sibling's imaged parcel area against
        # the shared original. Only recompute when at least one sibling reports it
        # (older pre-coverage manifests leave it None).
        covered_vals = [
            c["parcel_covered_ha"]
            for c in cards
            if c.get("parcel_covered_ha") is not None
        ]
        combined_cov_pct = (
            round(min(100.0, sum(covered_vals) / original_ha * 100), 2)
            if covered_vals
            else None
        )

        for card in cards:
            card["area_lost_pct"] = combined_lost_pct
            if combined_cov_pct is not None:
                card["parcel_coverage_pct"] = combined_cov_pct


def scan_jobs(output_dir: Path, with_polygon: bool = False) -> list[dict]:
    """Scan *output_dir*; return groups ``[{name, jobs}]`` with one-level folder support.

    *with_polygon* is forwarded to :func:`read_job_card` so each card embeds its
    best GeoJSON polygon under ``_geometry`` (used by the map-view endpoint).
    """
    if not output_dir.is_dir():
        return []

    root_jobs: list[dict] = []
    folder_groups: list[dict] = []

    for entry in sorted(output_dir.iterdir()):
        if not entry.is_dir():
            continue
        if is_folder_dir(entry):
            folder_jobs: list[dict] = []
            try:
                for sub in sorted(entry.iterdir()):
                    if sub.is_dir():
                        folder_jobs.append(
                            read_job_card(
                                sub, folder=entry.name, with_polygon=with_polygon
                            )
                        )
            except PermissionError:
                pass
            attach_route_index(folder_jobs)
            folder_jobs.sort(key=_tier_sort_key)
            folder_groups.append({"name": entry.name, "jobs": folder_jobs})
        else:
            root_jobs.append(
                read_job_card(entry, folder=None, with_polygon=with_polygon)
            )

    attach_route_index(root_jobs)
    root_jobs.sort(key=_tier_sort_key)

    groups: list[dict] = []
    if root_jobs:
        groups.append({"name": None, "jobs": root_jobs})
    groups.extend(folder_groups)

    _adjust_sibling_area_lost(groups)
    return groups


# ---------------------------------------------------------------------------
# Manifest / params reconstruction
# ---------------------------------------------------------------------------


def params_from_manifest(name: str, manifest: dict) -> dict:
    """Reconstruct best-effort job_params from a manifest (CLI-created jobs)."""
    parcels = manifest.get("parcels", {})
    props = manifest.get("properties", {})
    flight = manifest.get("flight", {})
    safety = manifest.get("home_safety", {})
    return {
        "job_name": name,
        "saved_at": None,
        "inputs": {
            "parcel_ids": parcels.get("parcel_ids", []),
            "property_ids": props.get("property_ids", []),
        },
        "flight": {
            "drone": flight.get("drone"),
            "height_m": flight.get("derived_height_m"),
            "subcategory": safety.get("operating_subcategory", "A3"),
        },
        "polygon": {
            "offset_m": 0.0,
            "simplify": "auto",
            "keepout": True,
        },
        "safety": {
            "preview_radius_m": safety.get("preview_radius_m"),
        },
        "custom_polygon_4326": None,
        "survey_outline": None,
    }


def check_cache_staleness(manifest: dict, cache_config) -> list[str]:
    """Return list of tile IDs missing from the local cache."""
    from flightmanager.storage.cache import check_tile_exists

    stale = []
    provenance = manifest.get("cache_provenance", {})
    for dataset in ("dem", "buildings"):
        for tile_id in provenance.get(dataset, {}).get("tile_ids", []):
            if not check_tile_exists(cache_config, dataset, tile_id):
                stale.append(f"{dataset}/{tile_id}")
    return stale


def refresh_status(manifest: dict, cache_config, current_pipeline_version: int) -> dict:
    """Decide whether a completed job should be re-computed (recompute-only refresh).

    Signals (per the 2026-06-17 plan): the job's recorded ``pipeline_version`` is
    older than the running code, or the local cache holds a newer copy of a source
    tile than the job used. Returns
    ``{"needs_refresh": bool, "reasons": [str], "missing_tiles": [str]}``.
    ``missing_tiles`` is informational — refresh re-fetches those from the network.
    """
    from flightmanager.storage.cache import newest_tile_fetch

    reasons: list[str] = []
    pv = manifest.get("pipeline_version", 0)
    if pv < current_pipeline_version:
        reasons.append(f"pipeline updated (v{pv} → v{current_pipeline_version})")

    provenance = manifest.get("cache_provenance", {})
    for dataset in ("dem", "buildings"):
        d = provenance.get(dataset, {})
        used_max = d.get("fetch_date_max")
        tile_ids = d.get("tile_ids", [])
        if used_max and tile_ids:
            newest = newest_tile_fetch(cache_config, dataset, tile_ids)
            if newest and newest > used_max:
                reasons.append(f"{dataset} source data updated")

    return {
        "needs_refresh": bool(reasons),
        "reasons": reasons,
        "missing_tiles": check_cache_staleness(manifest, cache_config),
    }


def scan_stale_jobs(
    output_dir: Path,
    cache_config,
    current_pipeline_version: int,
    folder: str | None = None,
) -> list[dict]:
    """List exported jobs that :func:`refresh_status` flags for recompute.

    Skips untouched batch skeletons (nothing built yet) and jobs without a
    manifest. Returns ``[{path, name, folder, reasons, missing_tiles}]`` —
    the one staleness scan shared by the web endpoint, the CLI ``refresh``
    command, and the MCP ``scan_stale`` tool.
    """
    stale: list[dict] = []
    for group in scan_jobs(output_dir):
        if folder is not None and group["name"] != folder:
            continue
        for card in group["jobs"]:
            if card.get("untouched"):
                continue
            _, _, job_dir = resolve_job_dir(output_dir, card["path"])
            manifest_path = job_dir / "manifest.json"
            if not manifest_path.exists():
                continue
            try:
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            except Exception:
                continue
            status = refresh_status(manifest, cache_config, current_pipeline_version)
            if status["needs_refresh"]:
                stale.append(
                    {
                        "path": card["path"],
                        "name": card["name"],
                        "folder": card["folder"],
                        "reasons": status["reasons"],
                        "missing_tiles": status["missing_tiles"],
                    }
                )
    return stale


def job_centroids(
    output_dir: Path,
    folder: str | None = None,
    paths: list[str] | None = None,
) -> list[tuple[float, float]]:
    """(lat, lon) centroids of job polygons — an explicit *paths* list, or a
    folder's jobs (``folder=None`` = every job). Jobs without geometry are
    skipped. Shared by the forecast/RTK/MGRS centroid resolution in the web
    router, CLI, and MCP.
    """
    from shapely.geometry import shape

    if paths:
        job_dirs = [resolve_job_dir(output_dir, p)[2] for p in paths]
    else:
        job_dirs = []
        for group in scan_jobs(output_dir):
            if folder is not None and group["name"] != folder:
                continue
            for card in group["jobs"]:
                job_dirs.append(resolve_job_dir(output_dir, card["path"])[2])

    centroids: list[tuple[float, float]] = []
    for jd in job_dirs:
        geom = best_polygon(jd)
        if geom:
            c = shape(geom).centroid
            centroids.append((c.y, c.x))
    return centroids
