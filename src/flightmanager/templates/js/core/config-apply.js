// ── Applying /api/config to the running page ─────────────────────────────────
//
// Called twice: once at startup (main.js:init) and again after the Settings panel
// saves. Before this module existed the block only ran at init, so saving a new
// default height / overlap / VLOS range / palette left the open editor showing the
// old values until the user reloaded -- while the panel cheerfully reported that
// the change had "taken effect immediately".
//
// The split below is the important part. `applyGlobalConfig` holds settings that
// belong to the app, and is always safe to re-run. `applyFormDefaults` prefills the
// editor's own inputs, which on a re-run would overwrite whatever job the user
// currently has open -- so it is gated on there being no open job and no unsaved
// edits.

import { st } from './state.js';
import { updateFolderHint, updateGsd, setSub, setSimpManual } from '../editor/form-controls.js';
import { initColorPalette } from '../jobs/job-ops.js';
import { initTplDefaults } from '../panels/tpl-modal.js';

// App-wide values. Safe to re-apply at any time.
export function applyGlobalConfig(cfg) {
  st.outputDir = cfg.output_dir || '';
  updateFolderHint();

  if (cfg.vlos_range_m)          st.takeoff.vlosRange   = cfg.vlos_range_m;
  if (cfg.overlap_front_pct)     st._cfgOverlapFront    = cfg.overlap_front_pct;
  if (cfg.overlap_side_pct)      st._cfgOverlapSide     = cfg.overlap_side_pct;
  if (cfg.auto_flight_speed_ms)  st._cfgDefaultSpeedMs  = cfg.auto_flight_speed_ms;
  if (cfg.max_area_loss_pct != null) st._cfgMaxAreaLossPct = cfg.max_area_loss_pct;
  if (cfg.color_palette) initColorPalette(cfg.color_palette);
  initTplDefaults(cfg);
}

// Editor prefill. Skipped when a job is open or the form has unsaved edits.
export function applyFormDefaults(cfg) {
  if (st._activeJob || st._dirty) return false;

  var sel = document.getElementById('dsel');
  if (cfg.default_drone && sel) sel.value = cfg.default_drone;
  if (cfg.subcategory) setSub(cfg.subcategory, true);
  if (cfg.offset_m !== undefined) document.getElementById('offset').value = cfg.offset_m;
  if (cfg.height_m) {
    var h0 = Math.round(cfg.height_m);
    document.getElementById('hgt').value = h0;
    document.getElementById('warn-radius').value = 3 * h0;
  }
  if (cfg.simplify && cfg.simplify !== 'auto') {
    setSimpManual(parseFloat(cfg.simplify) || 0, true);
  }
  document.getElementById('kochk').checked = cfg.keepout !== false;
  updateGsd();
  return true;
}

// Post-save entry point. Returns true when the editor form was refreshed too, so
// the caller can word its confirmation honestly.
export function applyLiveConfig(cfg) {
  applyGlobalConfig(cfg);
  return applyFormDefaults(cfg);
}
