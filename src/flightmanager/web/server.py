"""Browser UI server — launched with `flightmanager serve`.

Route groups:
  execution  — POST /api/preview, /api/export, /api/batch; GET /api/progress/{id}
  management — GET/PATCH/POST/DELETE /api/jobs/…; /api/merge; /api/polygon_op; /api/folders/…

Single-job-at-a-time: 409 returned if a job is already running.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import flightmanager.web._server_state as _st
from flightmanager.storage import job_store
from flightmanager.config import AppConfig
from flightmanager.web.routers import execution, insights, management, settings

# server.py lives in flightmanager/web/; templates are at flightmanager/templates.
_TEMPLATES_DIR = Path(__file__).parent.parent / "templates"

_WATCHER_TRIGGERS = frozenset({"job_params.json", "manifest.json", ".dkk-folder"})


def broadcast_event(event: dict) -> None:
    """Send an event dict to all connected SSE clients (fire-and-forget)."""
    import json

    data = json.dumps(event)
    for q in list(_st.event_queues):
        try:
            q.put_nowait(data)
        except asyncio.QueueFull:
            pass


async def _watch_output_dir(output_dir: Path) -> None:
    """Background task: watch output_dir for job store changes and broadcast."""
    from watchfiles import awatch

    try:
        async for changes in awatch(output_dir):
            modified_paths: set[str] = set()
            for _, changed_file in changes:
                p = Path(changed_file)
                if p.name not in _WATCHER_TRIGGERS:
                    continue
                try:
                    rel = p.parent.relative_to(output_dir)
                    parts = rel.parts
                    if len(parts) == 1:
                        modified_paths.add(parts[0])
                    elif len(parts) == 2:
                        modified_paths.add(f"{parts[0]}/{parts[1]}")
                except ValueError:
                    pass
            if modified_paths:
                broadcast_event(
                    {"type": "jobs_changed", "paths": sorted(modified_paths)}
                )
    except asyncio.CancelledError:
        pass
    except Exception as e:
        log.warning("Job watcher stopped unexpectedly: %s", e)


log = logging.getLogger(__name__)


# Rendered UI shell, keyed by asset token (one entry — a new token clears it).
_ui_cache: dict[str, str] = {}


def _asset_token() -> str:
    """Short content token over every template/JS/CSS file.

    The token is a path segment in the module URLs, so editing *any* JS file
    changes the URL of the *whole* module graph — relative imports resolve
    against the importing module's URL, so ``/static/v/<tok>/js/core/main.js``
    pulls ``/static/v/<tok>/js/map/map-init.js`` and so on.

    That is what makes browser/asset caches stop serving stale modules: with a
    fixed ``/static/js/...`` path, a cache keyed on URL has no way to know the
    file changed, and the app would boot a mix of old and new modules — which is
    exactly the failure this replaced. Because the URL now changes with the
    content, the versioned responses can also be marked immutable, so caching
    becomes a win instead of a hazard.

    Hashes file *contents*, not mtimes: a `git checkout` or branch switch
    rewrites mtimes without changing content, and hashing those would throw away
    every cached module for no reason. Content hashing also means reverting an
    edit restores the previous token, so the browser reuses what it already has.
    Only walked when the page shell is served (~48 files, ~540 KB), never per
    API call.
    """
    import hashlib

    h = hashlib.blake2b(digest_size=8)
    for p in sorted(_TEMPLATES_DIR.rglob("*")):
        if p.is_file() and not p.name.startswith("."):
            h.update(str(p.relative_to(_TEMPLATES_DIR)).encode())
            h.update(p.read_bytes())
    return h.hexdigest()


def _load_ui() -> str:
    import jinja2

    token = _asset_token()
    cached = _ui_cache.get(token)
    if cached is not None:
        return cached
    env = jinja2.Environment(
        loader=jinja2.FileSystemLoader(_TEMPLATES_DIR),
        autoescape=True,
    )
    html = env.get_template("ui.html").render(asset_token=token)
    _ui_cache.clear()  # only the current token is worth keeping
    _ui_cache[token] = html
    return html


@asynccontextmanager
async def _app_lifespan(app: FastAPI):
    output_dir = Path(_st.config.output.output_dir).resolve()
    task = asyncio.create_task(_watch_output_dir(output_dir))
    yield
    # Send shutdown sentinel to all /api/events clients so their generators
    # exit cleanly before uvicorn tears down the connections. Without this,
    # Starlette's listen_for_disconnect gets a CancelledError mid-wait and
    # uvicorn logs it as ERROR.
    for q in list(_st.event_queues):
        try:
            q.put_nowait(None)
        except asyncio.QueueFull:
            pass
    await asyncio.sleep(0.15)  # let all SSE generators drain their sentinel
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    from flightmanager.net_stats import print_summary as _print_net_stats

    _print_net_stats(_st.config.cache.cache_dir)


def _compute_default_speed() -> float:
    """Return the effective strip speed at the current default altitude.

    When auto_flight_speed_ms is None the speed is altitude-dependent; we
    compute it at the default altitude so the UI can show a sensible placeholder.
    The actual KMZ value is re-computed at export time.
    """
    from flightmanager.routing.wpml import resolve_strip_speed

    drone = _st.config.active_drone()
    H = drone.height_from_gsd(_st.config.flight.target_gsd_cm)
    return resolve_strip_speed(_st.config.flight, drone, H)


def create_app(config: AppConfig, config_path: str | None = None) -> FastAPI:  # noqa: C901
    _st.config = config
    _st.config_path = config_path

    app = FastAPI(
        title="dkk-flightmanager", docs_url=None, redoc_url=None, lifespan=_app_lifespan
    )

    @app.exception_handler(job_store.UnsafePathError)
    async def _unsafe_path_handler(request: Request, exc: job_store.UnsafePathError):
        """Turn a directory-traversal attempt into a clean 400 (not a 500)."""
        return JSONResponse(status_code=400, content={"detail": "Invalid path"})

    @app.middleware("http")
    async def _auth(request, call_next):
        """Optional bearer-token gate (groundwork for multi-user hosting).

        Off by default: when FLIGHTMANAGER_API_TOKEN is unset, every request
        passes through unchanged (today's localhost-only behavior). When set,
        /api/* and /mcp require ``Authorization: Bearer <token>`` (constant-time
        compare). The UI shell and /static stay public so the SPA can load and
        inject the token itself.
        """
        import hmac
        import os

        token = os.environ.get("FLIGHTMANAGER_API_TOKEN", "")
        if token and request.url.path.startswith(("/api/", "/mcp")):
            header = request.headers.get("Authorization", "")
            if not hmac.compare_digest(header, f"Bearer {token}"):
                return JSONResponse(status_code=401, content={"detail": "Unauthorized"})
        return await call_next(request)

    @app.middleware("http")
    async def _timing(request, call_next):
        """Log per-request latency so slow endpoints announce themselves.

        Threshold (ms) is read from FLIGHTMANAGER_SLOW_MS each request so it can
        be raised/lowered without a restart; <=0 disables. Requests at/over the
        threshold log at WARNING, the rest at DEBUG (silent at default level).
        SSE streams (/api/progress, /api/events) are skipped — they are
        long-lived by design and their duration is meaningless here.
        """
        import os
        import time

        path = request.url.path
        if path.startswith(("/api/progress", "/api/events")):
            return await call_next(request)
        t0 = time.perf_counter()
        response = await call_next(request)
        dt_ms = (time.perf_counter() - t0) * 1000
        try:
            slow_ms = float(os.environ.get("FLIGHTMANAGER_SLOW_MS", "500"))
        except ValueError:
            slow_ms = 500.0
        if slow_ms > 0:
            level = logging.WARNING if dt_ms >= slow_ms else logging.DEBUG
            log.log(
                level,
                "%s %s -> %d %.0fms",
                request.method,
                path,
                response.status_code,
                dt_ms,
            )
        return response

    @app.get("/", response_class=HTMLResponse)
    async def ui():
        return _load_ui()

    @app.get("/api/drones")
    async def get_drones():
        return [
            {
                "name": d.name,
                "label": d.label,
                "focal_length_mm": d.focal_length_mm,
                "pixel_pitch_um": d.pixel_pitch_um,
                "image_width_px": d.image_width_px,
                "image_height_px": d.image_height_px,
                "battery_minutes": d.battery_minutes,
                "min_capture_interval_s": d.min_capture_interval_s,
            }
            for d in _st.config.drones
        ]

    @app.get("/api/version")
    async def get_version():
        from flightmanager import __version__

        return {"name": "dkk-flightmanager", "version": __version__}

    @app.get("/api/stats")
    async def get_stats():
        from flightmanager.net_stats import get as _get_stats
        from flightmanager.storage.cache import query_disk_size

        data = _get_stats()
        data["cache_disk_bytes"] = query_disk_size(_st.config.cache.cache_dir)
        return data

    @app.get("/api/config")
    async def get_config():
        import os

        drone = _st.config.active_drone()
        return {
            "default_drone": _st.config.default_drone,
            "output_dir": str(Path(_st.config.output.output_dir).resolve()),
            "subcategory": _st.config.home_safety.operating_subcategory,
            "height_m": int(drone.height_from_gsd(_st.config.flight.target_gsd_cm)),
            "offset_m": _st.config.polygon.survey_offset_m,
            "simplify": (
                "auto"
                if _st.config.polygon.simplify_mode == "auto"
                else str(_st.config.polygon.simplify_tolerance_m)
            ),
            "keepout": _st.config.home_safety.offset_enabled,
            "vlos_range_m": _st.config.home_safety.vlos_range_m,
            "mml_api_key": os.environ.get("MML_API_KEY", ""),
            "overlap_front_pct": _st.config.flight.overlap_front_pct,
            "overlap_side_pct": _st.config.flight.overlap_side_pct,
            "auto_flight_speed_ms": _compute_default_speed(),
            "takeoff_security_height_m": _st.config.flight.takeoff_security_height_m,
            "rth_height_m": _st.config.flight.rth_height_m,
            "finish_action": _st.config.flight.finish_action,
            "rc_lost_action": _st.config.flight.rc_lost_action,
            "adv_slope_f": _st.config.flight.adv_slope_f,
            "adv_min_dip_m": _st.config.flight.adv_min_dip_m,
            "color_palette": _st.config.output.color_palette,
            "max_area_loss_pct": _st.config.home_safety.max_area_loss_pct,
        }

    app.include_router(execution.router)
    # insights before management: its /api/jobs/{path}/report.pdf, /api/mgrs_tiles,
    # /api/fit_circle, /api/rtk_stations, /api/launch_sites must match before
    # management's greedy /api/jobs/{path:path} catch-all.
    app.include_router(insights.router)
    app.include_router(management.router)
    app.include_router(settings.router)

    # Content-versioned assets. The token is ignored when locating the file — it
    # exists purely to make the URL change whenever any template/JS changes (see
    # _asset_token). Registered BEFORE the /static mount, which would otherwise
    # swallow the path and look for a literal "v/<token>/..." directory.
    @app.get("/static/v/{token}/{path:path}")
    async def versioned_asset(token: str, path: str):
        root = _TEMPLATES_DIR.resolve()
        target = (root / path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise HTTPException(status_code=404, detail="not found")
        return FileResponse(
            target,
            # Safe to cache hard: a content change produces a different URL.
            headers={"Cache-Control": "public, max-age=31536000, immutable"},
        )

    app.mount("/static", StaticFiles(directory=_TEMPLATES_DIR), name="static")

    from flightmanager.mcp_server import mcp as _mcp

    app.mount("/mcp", _mcp.sse_app())

    return app
