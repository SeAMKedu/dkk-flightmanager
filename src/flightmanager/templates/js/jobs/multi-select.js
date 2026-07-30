// ── Selection (one set for list + map) & merge modal ──────────────────────────
//
// The job list and the map view share ONE selection: `_selectedJobs` *is*
// `st.mv.selected` (the same Set object), so every reader — battery timeline,
// stat panel, bulk ops — sees the same jobs no matter which surface the click
// came from. All writes go through the helpers below, which paint the card class
// and the map polygon style together, so the two can never drift apart.
//
// Click model (file-manager semantics; wired in jobs-panel.js:buildJobCard):
//   click       -> selectOnly            ctrl/cmd+click -> toggleJobSelection
//   shift+click -> selectRange           double-click   -> open in the editor
// Clicking a polygon on the map stays a plain toggle (additive picking is the
// natural gesture there) but writes through the same helpers.

import { st } from '../core/state.js';
import { escHtml } from '../core/utils.js';
import { apiPost } from '../core/api.js';
import { showError } from '../editor/form-controls.js';
import { loadJobsList, visibleJobs } from './jobs-panel.js';
// Circular — only called at runtime:
import { getMvMode, mvSetSelStyle, _mvUpdateSelBar } from '../map/map-view.js';
import { openJob } from './job-ops.js';

export const _selectedJobs = st.mv.selected;  // Set<path> — shared with the map view
export const _selectedMeta = new Map();       // path -> job card object

// Anchor card for shift-click ranges; every non-shift click moves it.
var _selAnchor = null;

function _paint(path, on) {
  var card = document.querySelector('.jcard[data-path="' + CSS.escape(path) + '"]');
  if (card) card.classList.toggle('selected', on);
  if (getMvMode()) mvSetSelStyle(path, on);
}

function _add(j) {
  _selectedJobs.add(j.path);
  _selectedMeta.set(j.path, j);
  _paint(j.path, true);
}

function _drop(path) {
  _selectedJobs.delete(path);
  _selectedMeta.delete(path);
  _paint(path, false);
}

// Set membership for one job. `selected` omitted = toggle.
export function toggleJobSelection(j, selected) {
  if (selected === undefined) selected = !_selectedJobs.has(j.path);
  if (selected) _add(j); else _drop(j.path);
  _selAnchor = j.path;
  _updateSelBar();
}

// Plain click: this job becomes the whole selection.
export function selectOnly(j) {
  _selectedJobs.forEach(function(p){ if (p !== j.path) _drop(p); });
  _add(j);
  _selAnchor = j.path;
  _updateSelBar();
}

// Shift+click: replace the selection with the anchor→job span of the *visible*
// list. Collapsed folders are excluded — selecting cards nobody can see is a
// trap. The anchor stays put, so repeated shift-clicks grow/shrink the range.
export function selectRange(j) {
  var jobs = visibleJobs();
  var to = jobs.findIndex(function(x){ return x.path === j.path; });
  if (to < 0) { selectOnly(j); return; }
  var from = _selAnchor ? jobs.findIndex(function(x){ return x.path === _selAnchor; }) : -1;
  if (from < 0) { selectOnly(j); return; }
  var span = jobs.slice(Math.min(from, to), Math.max(from, to) + 1);
  var keep = new Set(span.map(function(x){ return x.path; }));
  _selectedJobs.forEach(function(p){ if (!keep.has(p)) _drop(p); });
  span.forEach(_add);
  _updateSelBar();
}

// Add/remove a batch of jobs with a single bar refresh — the folder select-all
// button toggles up to ~50 jobs at once, and in map view every bar refresh
// re-renders the battery timeline and the stat panel.
export function selectJobs(jobs) {
  (jobs || []).forEach(_add);
  if (jobs && jobs.length) _selAnchor = jobs[jobs.length - 1].path;
  _updateSelBar();
}

export function deselectJobs(jobs) {
  (jobs || []).forEach(function(j){ _drop(j.path); });
  _updateSelBar();
}

export function clearSelection() {
  Array.from(_selectedJobs).forEach(_drop);
  _selAnchor = null;
  _updateSelBar();
}

// Re-apply the highlight after the list is re-rendered (cards are rebuilt from
// scratch, so their .selected class has to be restored) and refresh the stored
// meta from the fresh card data.
export function refreshSelection(byPath) {
  Array.from(_selectedJobs).forEach(function(p) {
    var fresh = byPath && byPath.get(p);
    if (!fresh) { _drop(p); return; }   // job is gone
    _selectedMeta.set(p, fresh);
    _paint(p, true);
  });
  _updateSelBar();
}

export function _updateSelBar() {
  if (getMvMode()) { _mvUpdateSelBar(); return; }  // map view owns #mv-actions there
  var n = _selectedJobs.size;
  document.getElementById('mv-actions').classList.toggle('visible', n > 0);
  document.getElementById('mv-sel-count').textContent = n + ' selected';
  document.getElementById('mv-merge-btn').disabled = n < 2;
  var openBtn = document.getElementById('mv-open-btn');
  if (openBtn) {
    openBtn.style.display = n === 1 ? '' : 'none';
    if (n === 1) openBtn.dataset.path = Array.from(_selectedJobs)[0];
  }
}

export function openMergeModal() {
  if (_selectedJobs.size < 2) return;
  var jobs = Array.from(_selectedMeta.values());
  var names = jobs.map(function(j){ return j.name; });
  var allUntouched = jobs.every(function(j){ return j.untouched; });
  var strategyNote = allUntouched
    ? '(IDs will be combined — geometry re-fetched on preview)'
    : '(polygons will be unioned)';
  document.getElementById('merge-sources').innerHTML =
    'Merging: <b>' + names.map(escHtml).join(', ') + '</b><br>'
    + '<span style="font-size:9px;color:#64748b">' + strategyNote + '</span>';
  document.getElementById('merge-name').value = names[0] + '-merged';
  // Default to the sources' shared folder so the merge stays put; blank if mixed.
  var folders = jobs.map(function(j){ return j.folder || ''; });
  var common = folders.every(function(f){ return f === folders[0]; }) ? folders[0] : '';
  document.getElementById('merge-folder').value = common;
  document.getElementById('merge-del-src').checked = false;
  document.getElementById('merge-modal').classList.add('open');
  setTimeout(function(){ document.getElementById('merge-name').focus(); document.getElementById('merge-name').select(); }, 50);
}

export function closeMergeModal() {
  document.getElementById('merge-modal').classList.remove('open');
}

export async function submitMerge() {
  var newName = document.getElementById('merge-name').value.trim();
  if (!newName) { document.getElementById('merge-name').focus(); return; }
  var folder = document.getElementById('merge-folder').value.trim() || null;
  var delSrc  = document.getElementById('merge-del-src').checked;
  closeMergeModal();

  try {
    var merged = await apiPost('/api/merge', {
      job_paths: Array.from(_selectedJobs),
      new_name: newName,
      folder: folder,
      delete_sources: delSrc
    });
    clearSelection();
    await loadJobsList();
    if (merged && merged.path) {
      // The merge wrote a new job file; mark it as our own save so the
      // file-watcher doesn't flag the just-opened job as "modified externally".
      st._ownSavedJob = merged.path;
      openJob(merged.path);
    }
  } catch(e) { showError(e.detail || ('Merge failed: ' + e.message)); }
}
