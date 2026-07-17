#!/usr/bin/env python3
"""Strip legacy ``YYYYMMDD-NN-`` route-rename prefixes from job directory names.

The route-rename feature (renaming a job's directory to stamp its flight
order into the name) has been retired in favor of export-time filename
prefixing (``POST /api/export-route`` — see the "Export Route" dialog).
Job names stay clean going forward; this is a one-off tool to clean up jobs
that were renamed under the old convention. See route-index-plan.md Part C.

Usage:
    uv run python scripts/strip_route_prefixes.py                  # dry run, everything
    uv run python scripts/strip_route_prefixes.py --folder trip    # scope to one folder
    uv run python scripts/strip_route_prefixes.py --output-dir /path/to/output
    uv run python scripts/strip_route_prefixes.py --apply          # actually rename

Renames run in two phases (every job to a unique temp name, then to its final
name) so an A<->B swap of two prefixed names can't collide mid-way. A target
name that already exists outside this rename batch is skipped with a warning
rather than guessed at — re-run after resolving the collision by hand.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from flightmanager.config import load_config
from flightmanager.storage.job_store import (
    JobRenameError,
    is_folder_dir,
    is_job_dir,
    rename_job_dir,
    strip_route_prefix,
)


def _candidate_job_dirs(output_dir: Path, folder: str | None) -> list[Path]:
    """Every job directory under *output_dir*, scoped to *folder* if given."""
    out: list[Path] = []
    if not output_dir.is_dir():
        return out
    for entry in sorted(output_dir.iterdir()):
        if not entry.is_dir():
            continue
        if is_folder_dir(entry):
            if folder is not None and entry.name != folder:
                continue
            for sub in sorted(entry.iterdir()):
                if sub.is_dir() and is_job_dir(sub):
                    out.append(sub)
        elif folder is None and is_job_dir(entry):
            out.append(entry)
    return out


def _plan_for_parent(
    parent: Path, job_dirs: list[Path]
) -> tuple[list[tuple[Path, str]], list[str]]:
    """Work out (job_dir, new_name) renames for one parent dir's job_dirs.

    Returns (plan, warnings). A target colliding with a sibling outside this
    batch, or two jobs in the batch stripping to the same target, is skipped
    with a warning instead of guessed at.
    """
    all_siblings = {d.name for d in parent.iterdir() if d.is_dir()}
    prefixed = [(d, strip_route_prefix(d.name)) for d in job_dirs]
    prefixed = [(d, new) for d, new in prefixed if new != d.name]
    renaming_names = {d.name for d, _ in prefixed}

    plan: list[tuple[Path, str]] = []
    warnings: list[str] = []
    seen_targets: dict[str, Path] = {}
    for job_dir, new_name in prefixed:
        if new_name in seen_targets:
            warnings.append(
                f"SKIP {job_dir} -> {new_name!r}: another job in this batch "
                f"already targets that name ({seen_targets[new_name].name!r})"
            )
            continue
        collides = new_name in all_siblings and new_name not in renaming_names
        if collides:
            warnings.append(
                f"SKIP {job_dir} -> {new_name!r}: target already exists in {parent}"
            )
            continue
        seen_targets[new_name] = job_dir
        plan.append((job_dir, new_name))
    return plan, warnings


def _folder_of(job_dir: Path, output_dir: Path) -> str | None:
    return job_dir.parent.name if job_dir.parent != output_dir else None


def _parse_args():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--output-dir",
        default=None,
        help="Output dir (default: config.toml's output.output_dir)",
    )
    parser.add_argument(
        "--folder",
        default=None,
        help="Limit to one folder (default: all folders + root)",
    )
    parser.add_argument(
        "--config",
        default="config.toml",
        help="Path to config.toml (used to resolve --output-dir)",
    )
    parser.add_argument(
        "--apply", action="store_true", help="Actually rename (default: dry run)"
    )
    return parser.parse_args()


def _resolve_output_dir(args) -> Path | None:
    """Return the resolved, existing output dir, or None (error already printed)."""
    if args.output_dir:
        output_dir = Path(args.output_dir).resolve()
    else:
        try:
            cfg = load_config(args.config)
        except Exception as exc:  # noqa: BLE001
            print(f"Could not load config ({args.config}): {exc}", file=sys.stderr)
            return None
        output_dir = Path(cfg.output.output_dir).resolve()

    if not output_dir.is_dir():
        print(f"Output dir not found: {output_dir}", file=sys.stderr)
        return None
    return output_dir


def _build_plan(
    output_dir: Path, folder: str | None
) -> tuple[list[tuple[Path, str]], list[str]]:
    job_dirs = _candidate_job_dirs(output_dir, folder)
    by_parent: dict[Path, list[Path]] = {}
    for job_dir in job_dirs:
        by_parent.setdefault(job_dir.parent, []).append(job_dir)

    plan: list[tuple[Path, str]] = []
    warnings: list[str] = []
    for parent, dirs in by_parent.items():
        p, w = _plan_for_parent(parent, dirs)
        plan.extend(p)
        warnings.extend(w)
    return plan, warnings


def _print_plan(plan: list[tuple[Path, str]], warnings: list[str], apply: bool) -> None:
    for job_dir, new_name in plan:
        verb = "RENAME" if apply else "WOULD RENAME"
        print(f"{verb}  {job_dir.name!r} -> {new_name!r}  (in {job_dir.parent})")
    for w in warnings:
        print(f"WARNING: {w}")


def _execute_plan(plan: list[tuple[Path, str]], output_dir: Path) -> int:
    """Two-phase rename (temp names first). Returns renamed count, or -1 on a
    phase-1 error (phase-1 failures abort; phase-2 failures are per-job)."""
    staged: list[tuple[Path, str, str]] = []  # (parent, tmp_name, final_name)
    for i, (job_dir, new_name) in enumerate(plan):
        old_name = job_dir.name
        tmp_name = f"__srp_tmp_{i}__"
        try:
            rename_job_dir(job_dir, old_name, tmp_name, _folder_of(job_dir, output_dir))
        except JobRenameError as exc:
            print(f"ERROR renaming {old_name!r} to a temp name: {exc}", file=sys.stderr)
            return -1
        staged.append((job_dir.parent, tmp_name, new_name))

    renamed = 0
    for parent, tmp_name, final_name in staged:
        try:
            rename_job_dir(
                parent / tmp_name,
                tmp_name,
                final_name,
                _folder_of(parent / tmp_name, output_dir),
            )
            renamed += 1
        except JobRenameError as exc:
            print(
                f"ERROR renaming temp {tmp_name!r} to {final_name!r}: {exc}",
                file=sys.stderr,
            )
    return renamed


def main() -> int:
    args = _parse_args()
    output_dir = _resolve_output_dir(args)
    if output_dir is None:
        return 1

    plan, warnings = _build_plan(output_dir, args.folder)
    if not plan and not warnings:
        print("No job names carry a route-rename prefix. Nothing to do.")
        return 0

    _print_plan(plan, warnings, args.apply)
    if not args.apply:
        print(
            f"\nDry run: {len(plan)} job(s) would be renamed, "
            f"{len(warnings)} skipped. Re-run with --apply to actually rename."
        )
        return 0

    renamed = _execute_plan(plan, output_dir)
    if renamed < 0:
        return 1
    print(f"\nRenamed {renamed}/{len(plan)} job(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
