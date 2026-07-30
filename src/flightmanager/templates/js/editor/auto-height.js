// ── Auto height ───────────────────────────────────────────────────────────────
//
// Picks the highest flight height whose keep-out coverage loss stays within
// budget. Under the A2 1:1 rule the keep-out radius equals the flight height
// while the camera footprint grows much more slowly, so coverage loss only ever
// increases with height — "the height with the best coverage" is always the
// lowest one, which is why this is a budget search and not an optimum. See
// geo/auto_height.py for the arithmetic.
//
// Sticky, like the Route angle and Survey speed Auto pills: once on it re-solves
// after each preview, because the answer depends on the geometry and the
// buildings, not just on the form. Typing a height by hand turns it off.

import { st } from '../core/state.js';
import { apiPost } from '../core/api.js';
import { markDirty } from '../core/dirty-tracking.js';
import { getParams, showError } from './form-controls.js';
import { startPreview } from './preview-runner.js';

var _auto = false;
var _busy = false;
// Set while auto-height applies its own answer, so the resulting preview does
// not immediately re-solve and bounce the height back and forth.
var _applying = false;

export function isAutoHeight() { return _auto; }

function _render(note) {
  document.getElementById('hgt-auto-btn').classList.toggle('active', _auto);
  var el = document.getElementById('hgt-auto-note');
  if (el) el.innerHTML = note || '';
}

// Turn auto off without re-solving — called when the user edits height by hand.
export function clearAutoHeight(silent) {
  if (!_auto) return;
  _auto = false;
  _render('');
  if (!silent) markDirty();
}

export function setAutoHeightSilent(on) {
  _auto = !!on;
  _render('');
}

export async function autoHeight() {
  if (_auto) { clearAutoHeight(); return; }   // toggle off
  _auto = true;
  _render(' · <span style="color:#64748b">solving…</span>');
  markDirty();
  await solveAutoHeight();
}

// Re-solve and apply. Safe to call when auto is off (no-op) or already running.
export async function solveAutoHeight() {
  if (!_auto || _busy) return;
  var p = getParams();
  if (st.polyModified) p.custom_polygon = st.editedPoly;
  if (!p.parcel_ids.length && !p.property_ids.length && !p.custom_polygon) {
    _render('');
    return;   // nothing to measure yet; the next preview will trigger us again
  }
  _busy = true;
  try {
    p.session_id = st.sessionId;
    var r = await apiPost('/api/auto_height', p);
    if (!_auto) return;                      // switched off while we waited
    var hgt = document.getElementById('hgt');
    var changed = Math.round(parseFloat(hgt.value)) !== r.height_m;
    hgt.value = r.height_m;
    hgt.dispatchEvent(new Event('input', {bubbles: true}));  // GSD + speed + radius
    _render(_note(r));
    if (changed && !st.isRunning) {
      // The geometry the preview drew used the old height's keep-out, so it has
      // to be recomputed. _applying stops that preview re-entering the solver.
      _applying = true;
      try { await startPreview(); } finally { _applying = false; }
    }
  } catch (e) {
    _auto = false;
    _render('');
    showError(e.detail || ('Auto height failed: ' + e.message));
  } finally {
    _busy = false;
  }
}

function _note(r) {
  var col = r.budget_met ? '#16a34a' : '#dc2626';
  var txt = r.budget_met
    ? '&#9679; auto: ' + r.area_lost_pct.toFixed(1) + '% lost'
    : '&#9888; even ' + r.height_m + ' m loses ' + r.area_lost_pct.toFixed(1) + '%';
  return ' · <span style="color:' + col + '" title="Keep-out '
    + r.keepout_m + ' m (' + r.subcategory + '), budget ' + r.budget_pct + '%">' + txt + '</span>';
}

// Called by the preview completion hook.
export function onPreviewSettled() {
  if (_auto && !_applying) solveAutoHeight();
}

// Typing in the height field means the user is taking over.
document.getElementById('hgt').addEventListener('input', function(e) {
  if (e.isTrusted) clearAutoHeight();   // programmatic dispatches keep auto on
});
