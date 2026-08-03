// ── Settings panel ────────────────────────────────────────────────────────────

import { apiGet, apiPatch, ApiError } from '../core/api.js';
import { applyLiveConfig } from '../core/config-apply.js';
import { openModal, closeModal } from './modal-utils.js';

var _cfgSections   = [];   // [{id, label, fields:[...]}]
var _cfgValues     = {};   // key → current (possibly edited) value
var _cfgOrigValues = {};   // key → value as loaded from server
var _cfgFieldsByKey = {};  // key → field descriptor (for validation)
var _cfgErrors     = {};   // key → validation message, cleared on edit
var _cfgActiveSid  = null; // active section id
var _cfgSearchQ    = '';   // current search query

export async function openSettings() {
  var overlay = document.getElementById('cfg-overlay');
  overlay.style.display = 'flex';
  document.getElementById('cfg-search').value = '';
  _cfgSearchQ = '';
  try {
    var data = await apiGet('/api/settings');
    _cfgSections    = data.sections;
    _cfgValues      = {};
    _cfgOrigValues  = {};
    _cfgFieldsByKey = {};
    _cfgErrors      = {};
    for (var s of _cfgSections) {
      for (var f of s.fields) {
        _cfgValues[f.key]      = f.value;
        _cfgOrigValues[f.key]  = f.value;
        _cfgFieldsByKey[f.key] = f;
      }
    }
    _cfgRenderNav();
    _cfgActivate(_cfgSections[0]?.id);
  } catch(e) {
    _cfgStatus('Failed to load settings: ' + e.message, 'err');
  }
}

export function closeSettings() {
  if (_cfgIsDirty() && !confirm('Discard unsaved changes?')) return;
  _cfgClose();
}

// Revert every edit back to the values the server sent, and stay open. This used
// to be an alias for closeSettings(), which made the button a second ✕ -- "Discard"
// next to "Save" reads as "throw away my edits", not "leave".
export function discardSettings() {
  if (!_cfgIsDirty()) { _cfgStatus('No changes to discard.', 'ok'); return; }
  _cfgValues = Object.assign({}, _cfgOrigValues);
  _cfgErrors = {};
  _cfgRerender();
  _cfgUpdateNavDots();
  _cfgStatus('Changes discarded.', 'ok');
}

function _cfgClose() {
  document.getElementById('cfg-overlay').style.display = 'none';
  _cfgValues = {}; _cfgOrigValues = {}; _cfgSections = [];
  _cfgFieldsByKey = {}; _cfgErrors = {};
  _cfgStatus('');
}

// Re-render whatever pane is currently showing (a section, or search results).
function _cfgRerender() {
  if (_cfgSearchQ) _cfgRenderSearch(_cfgSearchQ);
  else _cfgActivate(_cfgActiveSid);
}

function _cfgIsDirty() {
  for (var key of Object.keys(_cfgValues)) {
    if (!_cfgValEq(_cfgValues[key], _cfgOrigValues[key])) return true;
  }
  return false;
}

function _cfgValEq(a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return String(a) === String(b);
}

function _cfgSectionDirty(section) {
  return section.fields.some(function(f) {
    return !_cfgValEq(_cfgValues[f.key], _cfgOrigValues[f.key]);
  });
}

// ── Nav ───────────────────────────────────────────────────────────────────────
function _cfgRenderNav() {
  var nav = document.getElementById('cfg-nav');
  nav.innerHTML = '';
  for (var s of _cfgSections) {
    (function(section) {
      var btn = document.createElement('button');
      btn.className = 'cfg-nav-item';
      btn.dataset.sid = section.id;
      var lbl = document.createElement('span');
      lbl.textContent = section.label;
      var dot = document.createElement('span');
      dot.className = 'cfg-nav-dot';
      btn.appendChild(lbl);
      btn.appendChild(dot);
      btn.onclick = function() {
        if (_cfgSearchQ) {
          _cfgSearchQ = '';
          document.getElementById('cfg-search').value = '';
          document.querySelectorAll('.cfg-nav-item').forEach(function(b) { b.style.display = ''; });
        }
        _cfgActivate(section.id);
      };
      nav.appendChild(btn);
    })(s);
  }
}

function _cfgUpdateNavDots() {
  for (var s of _cfgSections) {
    var btn = document.querySelector('.cfg-nav-item[data-sid="' + s.id + '"]');
    if (btn) btn.classList.toggle('dirty', _cfgSectionDirty(s));
  }
}

// Jumping to a section always leaves search mode. Previously this bailed straight
// back into _cfgRenderSearch whenever a query was active, so the nav highlight moved
// but the pane still showed "Search results" -- the nav looked broken while searching.
function _cfgActivate(sid) {
  _cfgActiveSid = sid;
  document.querySelectorAll('.cfg-nav-item').forEach(function(b) {
    b.classList.toggle('active', b.dataset.sid === sid);
  });
  var section = _cfgSections.find(function(s) { return s.id === sid; });
  if (!section) return;

  document.getElementById('cfg-section-title').textContent = section.label;
  var container = document.getElementById('cfg-fields');
  container.innerHTML = '';
  for (var field of section.fields) {
    container.appendChild(_cfgFieldEl(field));
  }
}

// ── Search ────────────────────────────────────────────────────────────────────
export function cfgSearch(q) {
  _cfgSearchQ = q.trim().toLowerCase();
  if (!_cfgSearchQ) {
    _cfgActivate(_cfgActiveSid);
    document.querySelectorAll('.cfg-nav-item').forEach(function(b) { b.style.display = ''; });
    return;
  }

  var matchingSids = new Set();
  for (var s of _cfgSections) {
    if (s.fields.some(function(f) { return _cfgFieldMatches(f, _cfgSearchQ); })) {
      matchingSids.add(s.id);
    }
  }
  document.querySelectorAll('.cfg-nav-item').forEach(function(b) {
    b.style.display = matchingSids.has(b.dataset.sid) ? '' : 'none';
  });

  _cfgRenderSearch(_cfgSearchQ);
}

function _cfgFieldMatches(field, q) {
  return (field.label + ' ' + field.description + ' ' + field.key).toLowerCase().includes(q);
}

function _cfgRenderSearch(q) {
  document.getElementById('cfg-section-title').textContent = 'Search results';
  var container = document.getElementById('cfg-fields');
  container.innerHTML = '';
  var found = false;
  for (var s of _cfgSections) {
    var matches = s.fields.filter(function(f) { return _cfgFieldMatches(f, q); });
    if (!matches.length) continue;
    found = true;
    var hdr = document.createElement('div');
    hdr.className = 'cfg-search-section-hdr';
    hdr.textContent = s.label;
    container.appendChild(hdr);
    for (var field of matches) {
      container.appendChild(_cfgFieldEl(field));
    }
  }
  if (!found) {
    var msg = document.createElement('div');
    msg.className = 'cfg-no-results';
    msg.textContent = 'No settings match "' + q + '"';
    container.appendChild(msg);
  }
}

// ── Field rendering ───────────────────────────────────────────────────────────
function _cfgFieldEl(field) {
  var wrap = document.createElement('div');
  wrap.className = 'cfg-field';
  wrap.dataset.key = field.key;

  var labelRow = document.createElement('div');
  labelRow.className = 'cfg-field-label';
  var lbl = document.createElement('span');
  lbl.textContent = field.label;
  labelRow.appendChild(lbl);
  if (field.unit) {
    var unit = document.createElement('span');
    unit.className = 'cfg-field-unit';
    unit.textContent = field.unit;
    labelRow.appendChild(unit);
  }
  wrap.appendChild(labelRow);

  if (field.description) {
    var desc = document.createElement('div');
    desc.className = 'cfg-field-desc';
    desc.textContent = field.description;
    wrap.appendChild(desc);
  }

  var row = document.createElement('div');
  row.className = 'cfg-field-row';

  var currentVal = _cfgValues[field.key];
  var input = _cfgMakeInput(field, currentVal);
  row.appendChild(input);

  // Rendered unconditionally for nullable fields. It used to be created only when
  // the value was non-null at render time, so once you typed into a blank nullable
  // field there was no button to get back to the default.
  if (field.nullable) {
    var clrBtn = document.createElement('button');
    clrBtn.className = 'cfg-nullable-clear';
    clrBtn.textContent = 'Use default';
    clrBtn.onclick = function() {
      _cfgSetValue(field.key, null, input);
      input.value = '';
      input.placeholder = 'default';
    };
    row.appendChild(clrBtn);
  }

  wrap.appendChild(row);

  var err = document.createElement('div');
  err.className = 'cfg-field-err';
  err.textContent = _cfgErrors[field.key] || '';
  if (_cfgErrors[field.key]) input.classList.add('cfg-invalid');
  wrap.appendChild(err);

  return wrap;
}

// Single write path for every input type: records the value, drops any stale
// validation error on that field, and repaints the modified ring + nav dots.
function _cfgSetValue(key, value, input) {
  _cfgValues[key] = value;
  if (_cfgErrors[key]) {
    delete _cfgErrors[key];
    input.classList.remove('cfg-invalid');
    var wrap = input.closest('.cfg-field');
    var errEl = wrap && wrap.querySelector('.cfg-field-err');
    if (errEl) errEl.textContent = '';
  }
  _cfgMarkModified(input, key);
  _cfgUpdateNavDots();
}

// Sentinel for "the box is empty but this field can't be null". Kept distinct from
// null (a legitimate value for nullable fields) and from NaN, which is what
// parseFloat('') used to produce -- JSON.stringify turns NaN into null, so blanking
// a required number silently posted null and came back as a 422.
var CFG_BLANK = Symbol('blank');

function _cfgMakeInput(field, currentVal) {
  var input;
  // A re-render (validation error, discard) can hand back the blank sentinel.
  // It must not reach input.value -- implicit Symbol→string conversion throws.
  if (currentVal === CFG_BLANK) currentVal = null;
  if (field.type === 'boolean') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'cfg-input cfg-input-bool';
    input.checked = currentVal === true;
    input.addEventListener('change', function() {
      _cfgSetValue(field.key, input.checked, input);
    });
  } else if (field.type === 'enum') {
    input = document.createElement('select');
    input.className = 'cfg-input';
    for (var opt of (field.options || [])) {
      var o = document.createElement('option');
      o.value = opt;
      o.textContent = (field.option_labels && field.option_labels[opt]) ? field.option_labels[opt] + ' (' + opt + ')' : opt;
      if (opt === currentVal) o.selected = true;
      input.appendChild(o);
    }
    input.addEventListener('change', function() {
      _cfgSetValue(field.key, input.value, input);
    });
  } else if (field.type === 'number' || field.type === 'integer') {
    input = document.createElement('input');
    input.type = 'number';
    input.className = 'cfg-input';
    input.value = currentVal !== null && currentVal !== undefined ? currentVal : '';
    // Inclusive bounds only. Exclusive ones (gt/lt) have no HTML equivalent and are
    // checked in _cfgValidate instead -- mapping them onto min/max let the browser
    // wave through the one value the server rejects.
    if (field.min !== undefined) input.min = field.min;
    if (field.max !== undefined) input.max = field.max;
    input.step = field.step !== undefined ? field.step : 1;
    if (field.nullable) input.placeholder = 'default';
    input.addEventListener('input', function() {
      var raw = input.value.trim();
      var v;
      if (raw === '')                     v = field.nullable ? null : CFG_BLANK;
      else if (field.type === 'integer')  v = parseInt(raw, 10);
      else                                v = parseFloat(raw);
      if (typeof v === 'number' && !isFinite(v)) v = CFG_BLANK;
      _cfgSetValue(field.key, v, input);
    });
  } else {
    input = document.createElement('input');
    input.type = 'text';
    input.className = 'cfg-input';
    input.value = currentVal !== null && currentVal !== undefined ? currentVal : '';
    if (field.nullable) input.placeholder = 'default';
    input.addEventListener('input', function() {
      _cfgSetValue(field.key, input.value === '' && field.nullable ? null : input.value, input);
    });
  }
  return input;
}

function _cfgMarkModified(input, key) {
  var isModified = !_cfgValEq(_cfgValues[key], _cfgOrigValues[key]);
  // Checkboxes have no border to tint, so the state rides on a wrapper class the
  // stylesheet turns into a dot. Previously they simply showed nothing.
  if (input.type === 'checkbox') {
    var wrap = input.closest('.cfg-field');
    if (wrap) wrap.classList.toggle('cfg-field-modified', isModified);
    return;
  }
  input.classList.toggle('cfg-modified', isModified);
}

// ── Validation ────────────────────────────────────────────────────────────────

// Catches locally what the server would otherwise reject with a 422: blanked
// required fields, and the exclusive gt/lt bounds that have no HTML attribute.
// Returns {key: message}.
function _cfgValidate(changes) {
  var errs = {};
  for (var key of Object.keys(changes)) {
    var f = _cfgFieldsByKey[key];
    var v = changes[key];
    if (v === CFG_BLANK) {
      errs[key] = 'This field is required.';
      continue;
    }
    if (!f || typeof v !== 'number') continue;
    if (f.exclusive_min !== undefined && v <= f.exclusive_min) {
      errs[key] = 'Must be greater than ' + f.exclusive_min + '.';
    } else if (f.exclusive_max !== undefined && v >= f.exclusive_max) {
      errs[key] = 'Must be less than ' + f.exclusive_max + '.';
    } else if (f.min !== undefined && v < f.min) {
      errs[key] = 'Must be at least ' + f.min + '.';
    } else if (f.max !== undefined && v > f.max) {
      errs[key] = 'Must be at most ' + f.max + '.';
    }
  }
  return errs;
}

// Show the errors and jump to the first one, so the user is never told a save
// failed without being shown which field did it.
function _cfgShowErrors(errs) {
  _cfgErrors = errs;
  var keys = Object.keys(errs);
  var firstKey = keys[0];
  var section = _cfgSections.find(function(s) {
    return s.fields.some(function(f) { return f.key === firstKey; });
  });
  if (section && !_cfgSearchQ && section.id !== _cfgActiveSid) _cfgActivate(section.id);
  else _cfgRerender();

  var el = document.querySelector('.cfg-field[data-key="' + firstKey + '"]');
  if (el) {
    el.scrollIntoView({block: 'center', behavior: 'smooth'});
    var input = el.querySelector('.cfg-input');
    if (input) input.focus();
  }
  var label = (_cfgFieldsByKey[firstKey] || {}).label || firstKey;
  _cfgStatus(keys.length === 1
    ? 'Cannot save: ' + label + ' - ' + errs[firstKey]
    : 'Cannot save: ' + keys.length + ' settings need attention (first: ' + label + ').', 'err');
}

// ── Save / Discard ────────────────────────────────────────────────────────────
export async function saveSettings() {
  var changes = {};
  for (var key of Object.keys(_cfgValues)) {
    if (!_cfgValEq(_cfgValues[key], _cfgOrigValues[key])) {
      changes[key] = _cfgValues[key];
    }
  }
  if (!Object.keys(changes).length) {
    _cfgStatus('No changes to save.', 'ok');
    return;
  }

  var localErrs = _cfgValidate(changes);
  if (Object.keys(localErrs).length) { _cfgShowErrors(localErrs); return; }

  var btn = document.getElementById('cfg-save-btn');
  btn.disabled = true;
  try {
    var res = await apiPatch('/api/settings', changes);
    _cfgOrigValues = Object.assign({}, _cfgValues);
    _cfgErrors = {};
    _cfgRerender();
    _cfgUpdateNavDots();
    if (res && res.persisted === false) {
      _cfgStatus('Applied, but config.toml could not be written (' + (res.persist_error || 'unknown error')
        + ') - the change will be lost on restart.', 'err');
    } else {
      // The page reads /api/config once at startup, so the editor is still holding
      // the pre-save defaults (height, overlaps, VLOS, palette...). Pull them again
      // rather than claiming everything already took effect.
      var refreshed = await _cfgRefreshLiveDefaults();
      _cfgStatus(refreshed
        ? 'Settings saved and applied. Open jobs keep the values they were saved with.'
        : 'Settings saved. Reload the page to apply them to the editor.', 'ok');
    }
  } catch(e) {
    if (e instanceof ApiError && e.detail && typeof e.detail === 'object') {
      var errs = e.detail.errors || {};
      if (Object.keys(errs).length) _cfgShowErrors(errs);
      else _cfgStatus('Save failed: ' + (e.detail.message || 'invalid settings'), 'err');
    } else if (e instanceof ApiError) {
      _cfgStatus('Save failed: ' + e.detail, 'err');
    } else {
      _cfgStatus('Network error: ' + e.message, 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

// Re-apply the server's new defaults to the running editor. Returns false if the
// caller should tell the user to reload instead.
async function _cfgRefreshLiveDefaults() {
  try {
    var cfg = await apiGet('/api/config');
    applyLiveConfig(cfg);
    return true;
  } catch {
    return false;
  }
}

function _cfgStatus(msg, kind) {
  var el = document.getElementById('cfg-status-msg');
  el.textContent = msg;
  el.className = kind || '';
  el.title = msg || '';
  // Errors stay until the next action. Only the transient "saved"/"no changes"
  // confirmations time out; an error that erases itself after 5 s is worse than none.
  if (msg && kind !== 'err') {
    setTimeout(function() { if (el.textContent === msg) { el.textContent = ''; el.title = ''; } }, 5000);
  }
}

// Escape closes the overlay (with the same unsaved-changes guard as the ✕). Every
// other modal in the app already did this; Settings was the one that trapped you.
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Escape') return;
  var overlay = document.getElementById('cfg-overlay');
  if (!overlay || overlay.style.display !== 'flex') return;
  // Let a search-in-progress swallow the first Escape, editor-style.
  if (document.activeElement === document.getElementById('cfg-search') && _cfgSearchQ) {
    document.getElementById('cfg-search').value = '';
    cfgSearch('');
    return;
  }
  e.stopPropagation();
  closeSettings();
});

// ── About modal ───────────────────────────────────────────────────────────────

var _STAT_LABELS = {
  dem:        'DEM tiles',
  buildings:  'Buildings',
  parcels:    'Parcels',
  properties: 'Properties',
  zones:      'UAS zones',
};

function _fmtBytes(n) {
  if (!n) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function _renderStats(data) {
  var el = document.getElementById('about-stats');
  if (!el) return;

  var totalDl = 0, totalHits = 0, totalBytes = 0;
  var rows = [];
  var sources = ['dem', 'buildings', 'parcels', 'properties', 'zones'];
  for (var src of sources) {
    var v = data[src] || {downloads: 0, hits: 0, bytes: 0};
    if (!v.downloads && !v.hits) continue;
    totalDl    += v.downloads;
    totalHits  += v.hits;
    totalBytes += v.bytes || 0;
    var parts = [];
    if (v.downloads) {
      var b = _fmtBytes(v.bytes);
      parts.push(v.downloads + ' fetched' + (b ? ' (' + b + ')' : ''));
    }
    if (v.hits) parts.push(v.hits + ' cached');
    var total = v.downloads + v.hits;
    if (total > 1 && v.hits) parts.push(Math.round(100 * v.hits / total) + '% cache rate');
    rows.push([_STAT_LABELS[src] || src, parts.join(',  ')]);
  }

  if (!rows.length) { el.innerHTML = ''; return; }

  b = _fmtBytes(totalBytes);
  var summary = totalDl + ' fetched,  ' + totalHits + ' cached' + (b ? ',  ' + b : '');

  var html = '<div class="about-stats-title">Session statistics</div>'
    + '<table class="about-stats-table">';
  for (var row of rows) {
    html += '<tr><td>' + row[0] + '</td><td>' + row[1] + '</td></tr>';
  }
  html += '<tr class="about-stats-total"><td>Total</td><td>' + summary + '</td></tr>';
  var diskB = _fmtBytes(data.cache_disk_bytes || 0);
  if (diskB) {
    html += '<tr class="about-stats-total"><td>Cache on disk</td><td>' + diskB + '</td></tr>';
  }
  html += '</table>';
  el.innerHTML = html;
}

export async function openAbout() {
  openModal('about-modal');
  try {
    var d = await apiGet('/api/version');
    document.getElementById('about-version').textContent = 'v' + d.version;
  } catch {}
  try {
    _renderStats(await apiGet('/api/stats'));
  } catch {}
}

export function closeAbout() {
  closeModal('about-modal');
}
