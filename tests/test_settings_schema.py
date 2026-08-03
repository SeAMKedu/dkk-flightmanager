"""Tests for the settings-editor schema builder (web/routers/settings.py).

The editor's schema is generated from the Pydantic models, so a new config field
appears in the UI automatically. That is the point of the design and also its one
hazard: without a `_FIELD_META` entry the field ships with a machine-derived label
like "Powerlines Ttl Days" and no description, sitting next to hand-written
siblings. These tests are the tripwire for that.
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from flightmanager.config import AppConfig, load_config, save_config
from flightmanager.web.routers.settings import (
    _FIELD_META,
    _SECTIONS_DEF,
    _build_sections,
    _extract_type_info,
    _field_errors,
)


@pytest.fixture(scope="module")
def sections():
    return _build_sections(load_config())


def _all_fields(sections):
    for section in sections:
        for field in section["fields"]:
            yield section, field


# ── Metadata coverage ────────────────────────────────────────────────────────


def test_every_visible_field_has_curated_metadata(sections):
    """No field reaches the UI with an auto-generated label.

    If this fails, add the listed key to `_FIELD_META` with a label, a unit where
    one applies, and a description -- or add it to `_SKIP_FIELDS` if it should not
    be user-editable.
    """
    missing = [
        f["key"] for _, f in _all_fields(sections) if f["key"] not in _FIELD_META
    ]
    assert not missing, f"fields missing _FIELD_META entries: {missing}"


def test_every_visible_field_has_a_description(sections):
    blank = [f["key"] for _, f in _all_fields(sections) if not f["description"].strip()]
    assert not blank, f"fields with no description: {blank}"


def test_labels_are_not_snake_case_echoes(sections):
    """A label that is just the field name title-cased is the auto-generated one."""
    echoes = [
        f["key"]
        for _, f in _all_fields(sections)
        if f["label"] == f["key"].split(".")[-1].replace("_", " ").title()
    ]
    assert not echoes, f"fields with auto-generated labels: {echoes}"


def test_no_meta_entries_for_fields_that_are_not_rendered(sections):
    """_FIELD_META should not accumulate keys for removed or skipped fields."""
    rendered = {f["key"] for _, f in _all_fields(sections)}
    orphans = sorted(set(_FIELD_META) - rendered)
    assert not orphans, f"_FIELD_META entries with no matching field: {orphans}"


def test_advanced_mode_params_are_hidden(sections):
    """The whole adv_* family belongs to the per-job Template Settings modal."""
    keys = {f["key"] for _, f in _all_fields(sections)}
    leaked = {k for k in keys if k.startswith("flight.adv_")}
    assert not leaked, f"advanced-mode params leaked into the editor: {leaked}"


def test_section_ids_are_unique_and_ordered(sections):
    ids = [s["id"] for s in sections]
    assert len(ids) == len(set(ids))
    assert ids == ["drone"] + [sid for sid, _ in _SECTIONS_DEF]


# ── Type extraction ──────────────────────────────────────────────────────────


def test_exclusive_bounds_are_not_collapsed_onto_min_max():
    """gt=0 must not surface as min=0.

    It did, so the browser accepted 0 on every `gt=0` field and the server then
    rejected it with a 422 the UI could barely display.
    """
    info = _extract_type_info({"type": "number", "exclusiveMinimum": 0})
    assert info["exclusive_min"] == 0
    assert "min" not in info


def test_inclusive_bounds_still_map_to_min_max():
    info = _extract_type_info({"type": "integer", "minimum": 0, "maximum": 100})
    assert info["min"] == 0
    assert info["max"] == 100
    assert "exclusive_min" not in info


def test_target_gsd_reaches_the_ui_as_exclusive(sections):
    field = next(
        f for _, f in _all_fields(sections) if f["key"] == "flight.target_gsd_cm"
    )
    assert field["exclusive_min"] == 0
    assert "min" not in field


def test_optional_field_is_marked_nullable():
    info = _extract_type_info(
        {"anyOf": [{"type": "number", "minimum": 0}, {"type": "null"}]}
    )
    assert info["nullable"] is True
    assert info["type"] == "number"
    assert info["min"] == 0


def test_enum_options_are_extracted():
    info = _extract_type_info({"enum": ["a", "b"]})
    assert info["type"] == "enum"
    assert info["options"] == ["a", "b"]


# ── WPML action enums ────────────────────────────────────────────────────────
#
# These two lists look interchangeable and are not: `autoLand` is a finishAction
# value only, `landing` is an executeRCLostAction value only, and `hover` is
# RC-lost only. The editor used to offer `autoLand` for RC-lost and `hover` for
# finish -- both written verbatim into the KMZ. Source: fixtures/20.template-kml.md
# and fixtures/30.waylines-wpml.md.


def test_finish_action_options_match_the_dji_spec(sections):
    field = next(
        f for _, f in _all_fields(sections) if f["key"] == "flight.finish_action"
    )
    assert set(field["options"]) == {
        "goHome",
        "noAction",
        "autoLand",
        "gotoFirstWaypoint",
    }


def test_rc_lost_action_options_match_the_dji_spec(sections):
    field = next(
        f for _, f in _all_fields(sections) if f["key"] == "flight.rc_lost_action"
    )
    assert set(field["options"]) == {"goBack", "landing", "hover"}


@pytest.mark.parametrize(
    "key,value",
    [
        ("finish_action", "hover"),  # RC-lost value offered as a finish action
        ("rc_lost_action", "autoLand"),  # finish value offered as an RC-lost action
        ("finish_action", "notAThing"),
        ("rc_lost_action", ""),
    ],
)
def test_off_spec_action_values_are_rejected(key, value):
    """These were plain `str` fields, so the settings API stored anything given."""
    raw = load_config().model_dump(mode="python")
    raw["flight"][key] = value
    with pytest.raises(ValidationError):
        AppConfig.model_validate(raw)


@pytest.mark.parametrize(
    "value", ["goHome", "noAction", "autoLand", "gotoFirstWaypoint"]
)
def test_spec_finish_actions_are_accepted(value):
    raw = load_config().model_dump(mode="python")
    raw["flight"]["finish_action"] = value
    assert AppConfig.model_validate(raw).flight.finish_action == value


@pytest.mark.parametrize("value", ["goBack", "landing", "hover"])
def test_spec_rc_lost_actions_are_accepted(value):
    raw = load_config().model_dump(mode="python")
    raw["flight"]["rc_lost_action"] = value
    assert AppConfig.model_validate(raw).flight.rc_lost_action == value


def test_template_settings_ignores_off_spec_actions():
    """apply_template_settings assigns directly, bypassing the Literal annotation."""
    from flightmanager.config import apply_template_settings

    cfg = load_config()
    apply_template_settings(
        cfg, {"finish_action": "hover", "rc_lost_action": "autoLand"}
    )
    assert cfg.flight.finish_action == "goHome"
    assert cfg.flight.rc_lost_action == "goBack"

    apply_template_settings(
        cfg, {"finish_action": "autoLand", "rc_lost_action": "landing"}
    )
    assert cfg.flight.finish_action == "autoLand"
    assert cfg.flight.rc_lost_action == "landing"


# ── Persistence ──────────────────────────────────────────────────────────────


_ANNOTATED = """\
# a hand-written header
default_drone = "m3m"

[flight]
# why this value matters
target_gsd_cm = 2.7           # cm/px, aligned inline comment
max_height_agl_m = 110        # int in the file, float on the model

[cache]
offline = false

[[drones]]
name = "m3m"
label = "Mavic 3 Multispectral"
drone_enum = 77
payload_enum = 68
focal_length_mm = 12.3
pixel_pitch_um = 3.3
image_width_px = 5280
image_height_px = 3956
"""


def _write(tmp_path, text=_ANNOTATED):
    path = tmp_path / "config.toml"
    path.write_text(text, encoding="utf-8")
    return path


def test_saving_an_unchanged_config_is_a_byte_for_byte_no_op(tmp_path):
    """The strongest statement of "nothing is lost".

    save_config used to be a tomllib -> dict -> tomli-w round trip, which re-emitted
    a fresh document: one save stripped every comment and materialised every
    implicit default. It now edits the parsed document in place with tomlkit.
    """
    path = _write(tmp_path)
    before = path.read_text(encoding="utf-8")

    save_config(load_config(path), path)

    assert path.read_text(encoding="utf-8") == before


def test_comments_survive_a_real_edit(tmp_path):
    path = _write(tmp_path)
    cfg = load_config(path)
    cfg.flight.target_gsd_cm = 3.4
    save_config(cfg, path)

    out = path.read_text(encoding="utf-8")
    assert "# a hand-written header" in out
    assert "# why this value matters" in out
    assert "target_gsd_cm = 3.4" in out
    assert "# cm/px, aligned inline comment" in out  # the edited line keeps its own


def test_int_valued_field_is_not_churned_into_a_float(tmp_path):
    """`max_height_agl_m = 110` must not become `110.0` on an unrelated save.

    tomlkit items subclass their primitives, so `Integer(110) == 110.0`; the
    skip-if-unchanged check in _set_if_changed relies on that.
    """
    path = _write(tmp_path)
    cfg = load_config(path)
    cfg.cache.offline = True
    save_config(cfg, path)

    out = path.read_text(encoding="utf-8")
    assert "max_height_agl_m = 110  " in out or "max_height_agl_m = 110 " in out
    assert "110.0" not in out


def test_implicit_defaults_are_not_materialised(tmp_path):
    """A key the file left out stays out while it holds its default value."""
    path = _write(tmp_path)
    cfg = load_config(path)
    cfg.flight.target_gsd_cm = 3.4
    save_config(cfg, path)

    out = path.read_text(encoding="utf-8")
    assert "rth_height_m" not in out  # default, absent from the file
    assert "color_palette" not in out  # default_factory list
    assert "[[satellites.tracked]]" not in out  # list-of-model default
    assert "[properties]" not in out  # section with nothing to write


def test_changed_non_default_is_appended_even_if_absent(tmp_path):
    path = _write(tmp_path)
    cfg = load_config(path)
    cfg.flight.rth_height_m = 95.0  # absent from the file, now non-default
    cfg.weather.forecast_days = 10  # whole section absent from the file
    save_config(cfg, path)

    assert load_config(path).flight.rth_height_m == 95.0
    assert load_config(path).weather.forecast_days == 10


def test_unmanaged_sections_are_untouched(tmp_path):
    """Drone profiles are not in _SAVE_SECTIONS and must round-trip verbatim."""
    path = _write(tmp_path)
    cfg = load_config(path)
    cfg.cache.offline = True
    save_config(cfg, path)

    reloaded = load_config(path)
    assert [d.name for d in reloaded.drones] == ["m3m"]
    assert "[[drones]]" in path.read_text(encoding="utf-8")


def test_save_config_backs_up_the_previous_file(tmp_path):
    """Cheap backstop: config.toml is gitignored, so a bad write is unrecoverable."""
    path = _write(tmp_path)
    original = path.read_text(encoding="utf-8")

    cfg = load_config(path)
    cfg.flight.target_gsd_cm = 3.4
    save_config(cfg, path)

    backup = tmp_path / "config.toml.bak"
    assert backup.exists()
    assert backup.read_text(encoding="utf-8") == original


# ── Validation error shaping ─────────────────────────────────────────────────


def test_field_errors_are_keyed_by_dotted_path():
    """The client rings the offending input, so errors must carry its key.

    The old handler sent `str(exc)` -- a multi-line dump ending in a pydantic.dev
    URL -- into a one-line status bar that truncated all of it away.
    """
    raw = load_config().model_dump(mode="python")
    raw["flight"]["target_gsd_cm"] = 0

    with pytest.raises(ValidationError) as exc_info:
        AppConfig.model_validate(raw)

    errors = _field_errors(exc_info.value)
    assert "flight.target_gsd_cm" in errors
    assert "greater than 0" in errors["flight.target_gsd_cm"]
    assert "pydantic.dev" not in errors["flight.target_gsd_cm"]


def test_field_errors_reports_every_bad_field():
    raw = load_config().model_dump(mode="python")
    raw["flight"]["target_gsd_cm"] = 0
    raw["cache"]["dem_ttl_days"] = -1

    with pytest.raises(ValidationError) as exc_info:
        AppConfig.model_validate(raw)

    errors = _field_errors(exc_info.value)
    assert set(errors) == {"flight.target_gsd_cm", "cache.dem_ttl_days"}
