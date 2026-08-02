// ── Jobs panel ────────────────────────────────────────────────────────────────

import { st } from '../core/state.js';
import { escHtml } from '../core/utils.js';
import { apiGet, apiPost } from '../core/api.js';
import { showError, updateFolderHint } from '../editor/form-controls.js';
// Circular — only called at runtime:
import { toggleJobSelection, selectOnly, selectRange, selectJobs, deselectJobs,
         clearSelection, refreshSelection, _selectedJobs } from './multi-select.js';
import { toggleCardMenu } from './card-menu.js';
import { pumpMapResize } from '../map/map-init.js';
import { mvSetHoverStyle } from '../map/map-view.js';   // runtime-only (circular)
import { openJob } from './job-ops.js';

var _jpOpen = localStorage.getItem('jp-open') !== 'false';
export var _jobsCache = [];
export var _jobsGroups = [];

function _jpStickyRefresh() {
  var list = document.getElementById('jp-list');
  if (!list) return;
  var listRect = list.getBoundingClientRect();
  var offset = 0;
  list.querySelectorAll(':scope > .jfolder').forEach(function(folder) {
    var hdr = folder.querySelector(':scope > .jfolder-hdr');
    if (!hdr) return;
    hdr.style.top = offset + 'px';
    var fr = folder.getBoundingClientRect();
    var top = fr.top - listRect.top;
    var bottom = fr.bottom - listRect.top;
    var hdrH = hdr.offsetHeight;
    if (top < offset && bottom > offset + hdrH) offset += hdrH;
  });
}
document.getElementById('jp-list').addEventListener('scroll', _jpStickyRefresh);

// Click the empty space below/between the cards to drop the selection — the
// file-manager gesture. Folder headers keep their own open/close click.
document.getElementById('jp-list').addEventListener('click', function(e) {
  if (e.target.closest('.jcard') || e.target.closest('.jfolder-hdr')) return;
  clearSelection();
});

// Ordered job data for the cards currently on screen — what shift-click ranges
// over. Cards inside a collapsed folder are still in the DOM but have no
// offsetParent, so they drop out.
export function visibleJobs() {
  var byPath = new Map();
  _jobsCache.forEach(function(j){ byPath.set(j.path, j); });
  return Array.from(document.querySelectorAll('#jp-list .jcard'))
    .filter(function(c){ return c.offsetParent !== null; })
    .map(function(c){ return byPath.get(c.dataset.path); })
    .filter(Boolean);
}

// #jp.closed's margin-left transition in jobs.css — keep the two in step.
var JP_SLIDE_MS = 200;

export function setJpOpen(open) {
  _jpOpen = open;
  localStorage.setItem('jp-open', open ? 'true' : 'false');
  document.getElementById('jp').classList.toggle('closed', !open);
  document.getElementById('jp-tog').innerHTML = open ? '&#9664;' : '&#9654;';
  document.getElementById('jp-tog').title = open ? 'Hide jobs panel' : 'Show jobs panel';
  pumpMapResize(JP_SLIDE_MS);   // the 260 px slide resizes the map container
}
export function toggleJp() { setJpOpen(!_jpOpen); }

document.getElementById('jp-filter').addEventListener('input', function() {
  renderJobsList(_jobsGroups);
});

// ── Hover link between the list and the map ─────────────────────────────────
//
// The jobs panel stays visible over the map view, so with fifty polygons on
// screen "which card is that shape" is a constant question. Pointing at either
// half now lights up the other. Both directions are hover-only: the highlight
// never touches the selection, and pointing at a polygon deliberately does not
// scroll the list — a list that jumped under the cursor on every polygon the
// mouse crossed would be worse than the question it answers.
//
// Delegated rather than per-card, because the cards are rebuilt wholesale on
// every save, rename and job event; _hoverPath tracks the current card so
// moving *within* one card doesn't re-fire.
var _hoverPath = null;

function _hoverEnter(path) {
  if (_hoverPath === path) return;
  if (_hoverPath) mvSetHoverStyle(_hoverPath, false);
  _hoverPath = path;
  if (path) mvSetHoverStyle(path, true);
}

document.getElementById('jp-list').addEventListener('mouseover', function(e) {
  if (!st._mvMode) return;                      // no polygons drawn in editor mode
  var card = e.target.closest && e.target.closest('.jcard');
  _hoverEnter(card ? card.dataset.path : null);
});
document.getElementById('jp-list').addEventListener('mouseleave', function() {
  _hoverEnter(null);
});

/**
 * Light up one job's card — called by the map when a polygon is hovered.
 * Every other card is cleared in the same pass, so `(null, false)` is also the
 * blanket reset used when the map view closes and no stale card can be left lit.
 */
export function setCardHoverLink(path, on) {
  var list = document.getElementById('jp-list');
  Array.from(list.querySelectorAll('.jcard')).forEach(function(c) {
    c.classList.toggle('hover-link', !!on && c.dataset.path === path);
  });
}

export async function loadJobsList() {
  try {
    var data;
    try { data = await apiGet('/api/jobs'); } catch { return; }
    _jobsGroups = data.groups || [];
    _jobsCache = [];
    _jobsGroups.forEach(function(g){ _jobsCache = _jobsCache.concat(g.jobs || []); });
    if (_jobsCache.length > 0 && localStorage.getItem('jp-open') === null) {
      setJpOpen(true);
    }
    renderJobsList(_jobsGroups);
    // Cards were rebuilt: restore the highlight, refresh each selected job's
    // stored meta from the new card data, and drop paths that no longer exist.
    var byPath = new Map();
    _jobsCache.forEach(function(j){ byPath.set(j.path, j); });
    refreshSelection(byPath);
  } catch(e) { console.error('[loadJobsList]', e); }
}

// The list is rebuilt from scratch on every save, rename, colour change, delete
// and job SSE event. Restoring scrollTop across the rebuild is what stops the
// panel snapping back to the top each time — with a hundred jobs, renaming one
// near the bottom otherwise loses your place on every keystroke's save. The
// browser clamps the value on its own when the new list is shorter (a filter).
function renderJobsList(groups) {
  var list = document.getElementById('jp-list');
  var scroll = list.scrollTop;
  _renderJobsList(list, groups);
  list.scrollTop = scroll;
}

function _renderJobsList(list, groups) {
  var filter = (document.getElementById('jp-filter').value || '').toLowerCase();
  list.innerHTML = '';

  if (filter) {
    var matched = _jobsCache.filter(function(j){ return j.name.toLowerCase().includes(filter); });
    if (!matched.length) {
      list.innerHTML = '<div style="padding:16px 8px;color:#475569;font-size:11px;text-align:center">No matches</div>';
      return;
    }
    matched.forEach(function(j){ list.appendChild(buildJobCard(j)); });
    return;
  }

  var hasNamedGroups = groups.some(function(g){ return g.name !== null; });
  if (!_jobsCache.length && !hasNamedGroups) {
    list.innerHTML = '<div style="padding:16px 8px;color:#475569;font-size:11px;text-align:center">No saved jobs yet</div>';
    return;
  }

  groups.forEach(function(g) { list.appendChild(buildFolderSection(g)); });
  _jpStickyRefresh();
}

function buildFolderSection(group) {
  var frag = document.createDocumentFragment();
  var isRoot = group.name === null || group.name === undefined;
  var folderKey = isRoot ? null : group.name;
  var storageKey = 'jf-open-' + (isRoot ? '__root__' : group.name);
  var isOpen = localStorage.getItem(storageKey) !== 'false';

  var displayName = isRoot ? (st.outputDir.split('/').pop() || 'output') : group.name;
  var dataFolder = isRoot ? '' : escHtml(group.name);

  var hdr = document.createElement('div');
  hdr.className = 'jfolder-hdr';
  hdr.innerHTML = '<span class="jfolder-caret' + (isOpen ? ' open' : '') + '">&#9658;</span>'
    + '<span class="jfolder-name" title="' + escHtml(displayName) + '">' + escHtml(displayName) + '</span>'
    + '<span class="jfolder-count">' + group.jobs.length + '</span>'
    + '<button class="jfolder-sel-all-btn" title="Select all in folder">&#10003;</button>'
    + '<button class="jfolder-map-btn" data-folder="' + dataFolder + '" title="Show jobs on map"'
    + ' onclick="showFolderOnMap(event,' + (isRoot ? 'null' : '\'' + escHtml(group.name) + '\'') + ')">Map</button>';

  var container = document.createElement('div');
  container.className = 'jfolder';
  var jobs = document.createElement('div');
  jobs.className = 'jfolder-jobs' + (isOpen ? '' : ' hidden');

  hdr.querySelector('.jfolder-sel-all-btn').addEventListener('click', function(e) {
    e.stopPropagation();
    var folderJobs = group.jobs || [];
    var allSelected = folderJobs.length > 0 && folderJobs.every(function(j){ return _selectedJobs.has(j.path); });
    if (allSelected) deselectJobs(folderJobs); else selectJobs(folderJobs);
  });

  hdr.addEventListener('click', function(e) {
    if (e.target.closest('button')) return;
    isOpen = !isOpen;
    localStorage.setItem(storageKey, isOpen ? 'true' : 'false');
    jobs.classList.toggle('hidden', !isOpen);
    hdr.querySelector('.jfolder-caret').classList.toggle('open', isOpen);
  });

  // Double-click the name to rename the folder (real folders only, not root).
  if (!isRoot) {
    var nameEl = hdr.querySelector('.jfolder-name');
    nameEl.title = 'Double-click to rename';
    nameEl.addEventListener('dblclick', function(e) {
      e.stopPropagation();
      _startFolderRename(group.name, nameEl);
    });
  }

  jobs.addEventListener('dragover', function(e) { e.preventDefault(); });
  // Dropping on the folder body (not on a card) sends the dragged block to the
  // end of this folder's route. Cross-folder drops are not a reorder.
  jobs.addEventListener('drop', function(e) {
    e.preventDefault();
    if (!st.drag.paths || st.drag.folder !== folderKey) return;
    import('./drag-reorder.js').then(function(m){ m._finishDrop(group, folderKey, null, 'after'); });
  });

  (group.jobs || []).forEach(function(j){ jobs.appendChild(buildJobCard(j, group, folderKey)); });
  container.appendChild(hdr);
  container.appendChild(jobs);
  frag.appendChild(container);
  return frag;
}

function _startFolderRename(oldName, nameEl) {
  var input = document.createElement('input');
  input.className = 'jcard-rename-input';
  input.value = oldName;
  // The header swallows single clicks to toggle; keep them off the input.
  input.addEventListener('click', function(e){ e.stopPropagation(); });
  nameEl.replaceWith(input);
  input.focus(); input.select();
  var committed = false;
  function commit() {
    if (committed) return; committed = true;
    var newName = input.value.trim();
    if (!newName || newName === oldName) { loadJobsList(); return; }
    _doFolderRename(oldName, newName);
  }
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', function(e) {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { committed = true; loadJobsList(); }
  });
}

async function _doFolderRename(oldName, newName) {
  try {
    await apiPost('/api/folders/' + encodeURIComponent(oldName) + '/rename', { new_name: newName });
    // If the open job lives in the renamed folder, repoint its path + breadcrumb.
    if (st._activeJob && st._activeJob.indexOf(oldName + '/') === 0) {
      st._activeJob = newName + st._activeJob.slice(oldName.length);
    }
    if (st._activeJobFolder === oldName) {
      st._activeJobFolder = newName;
      updateFolderHint();
    }
    await loadJobsList();
  } catch (e) {
    showError(e.detail || ('Folder rename failed: ' + e.message));
    await loadJobsList();
  }
}

export function buildJobCard(j, group, folderKey) {
  var card = document.createElement('div');
  var isActive = j.path === st._activeJob;
  var isSelected = _selectedJobs.has(j.path);
  var isReady = !!j.takeoff_point_4326;
  card.className = 'jcard'
    + (isActive ? ' active' : '')
    + (j.status === 'failed' ? ' failed' : '')
    + (isSelected ? ' selected' : '');
  card.dataset.path = j.path;
  var date = j.saved_at || j.run_at || '';
  var dateStr = date ? new Date(date).toLocaleString('fi-FI',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '—';
  var meta = [dateStr, j.area_ha != null ? j.area_ha.toFixed(1)+' ha' : '', j.drone||''].filter(Boolean).join(' · ');

  var priorityBadge = '';
  if (isReady && !j.skipped) {
    priorityBadge = j.route_index != null
      ? '<span class="jbadge priority">' + j.route_index + '</span>'
      : '<span class="jbadge priority" style="opacity:.45">&middot;</span>';
  }

  var badge = j.status === 'failed' ? '<span class="jbadge fail">!</span>'
    : j.untouched              ? '<span class="jbadge untouched">new</span>'
    : j.flight_ready === true  ? '<span class="jbadge ok">&#10003;</span>'
    : j.needs_review === true  ? '<span class="jbadge wrn">!</span>'
    : '';
  var koLine = (j.area_lost_pct != null && j.area_lost_pct >= st._cfgMaxAreaLossPct)
    ? '<div class="jcard-ko">−' + j.area_lost_pct.toFixed(0) + '% keepout</div>'
    : '';
  var dragHandle = isReady
    ? '<span class="jcard-drag" title="Drag to reorder">&#8942;&#8942;</span>'
    : '<span class="jcard-drag" style="visibility:hidden" aria-hidden="true">&#8942;&#8942;</span>';
  var thumb = j.thumbnail_svg || '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#1e293b"/><text x="32" y="40" text-anchor="middle" font-size="28" fill="#334155">?</text></svg>';
  card.innerHTML =
    dragHandle
    + '<div class="jcard-thumb">' + thumb + '</div>'
    + '<div class="jcard-body">'
    +   '<div class="jcard-name">' + escHtml(j.name) + '</div>'
    +   '<div class="jcard-meta">' + escHtml(meta) + '</div>'
    +   koLine
    + '</div>'
    + '<div class="jcard-right">' + priorityBadge + badge
    +   '<button class="jcard-menu-btn" title="Actions">&#8942;</button>'
    + '</div>';

  card.querySelector('.jcard-menu-btn').addEventListener('click', function(e) {
    toggleCardMenu(e, j);
  });

  // File-manager click model: click selects, ctrl/cmd toggles, shift ranges,
  // double-click opens. Failed jobs are selectable (so they can be bulk-deleted)
  // but not openable.
  var _inert = function(e) {
    return e.target.closest('.jcard-menu-btn') || e.target.closest('.jmenu')
        || e.target.closest('.jcard-drag') || e.target.closest('.jcard-rename-input');
  };
  card.addEventListener('click', function(e) {
    if (_inert(e)) return;
    if (e.shiftKey) selectRange(j);
    else if (e.metaKey || e.ctrlKey) toggleJobSelection(j);
    else selectOnly(j);
  });
  if (j.status !== 'failed') {
    card.addEventListener('dblclick', function(e) {
      if (_inert(e)) return;
      e.preventDefault();  // a shift/ctrl double-click would otherwise select text
      openJob(j.path);
    });
  }

  if (isReady && group) {
    card.draggable = true;
    card.addEventListener('dragstart', function(e) {
      // Dragging an unselected card makes it the selection first (OS behaviour);
      // dragging a selected one takes the whole selection along.
      if (!_selectedJobs.has(j.path)) selectOnly(j);
      // Only this folder's routable jobs can reorder, so a selection spanning
      // folders drags just the part that lives here.
      var paths = (group.jobs || []).filter(function(x) {
        return _selectedJobs.has(x.path) && x.takeoff_point_4326 && !x.skipped;
      }).map(function(x){ return x.path; });
      if (!paths.length) paths = [j.path];
      st.drag.paths = paths;
      st.drag.path = j.path;
      st.drag.folder = folderKey;
      e.dataTransfer.effectAllowed = 'move';
      _setDragGhost(e, paths.length);
      paths.forEach(function(p) {
        var c = document.querySelector('.jcard[data-path="' + CSS.escape(p) + '"]');
        if (c) c.classList.add('dragging');
      });
    });
    card.addEventListener('dragend', function() {
      st.drag.paths = null; st.drag.path = null; st.drag.folder = null;
      document.querySelectorAll('.jcard').forEach(function(c) {
        c.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom');
      });
    });
    card.addEventListener('dragover', function(e) {
      if (!st.drag.paths || st.drag.folder !== folderKey) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      document.querySelectorAll('.jcard').forEach(function(c) {
        c.classList.remove('drag-over-top', 'drag-over-bottom');
      });
      if (st.drag.paths.indexOf(j.path) !== -1) return;  // dropping on itself: no line
      var rect = card.getBoundingClientRect();
      card.classList.add(e.clientY < rect.top + rect.height / 2 ? 'drag-over-top' : 'drag-over-bottom');
    });
    card.addEventListener('dragleave', function() {
      card.classList.remove('drag-over-top', 'drag-over-bottom');
    });
    card.addEventListener('drop', function(e) {
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('drag-over-top', 'drag-over-bottom');
      if (!st.drag.paths || st.drag.folder !== folderKey) return;
      if (st.drag.paths.indexOf(j.path) !== -1) return;
      var rect = card.getBoundingClientRect();
      var pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      import('./drag-reorder.js').then(function(m){ m._finishDrop(group, folderKey, j.path, pos); });
    });
  }

  return card;
}

// Multi-drag ghost: the browser's default drag image is the one grabbed card,
// which reads as "moving one job". Swap in an "N jobs" pill instead. The element
// has to be in the document when setDragImage() reads it, hence the next-tick
// removal.
var _dragGhostEl = null;
function _setDragGhost(e, n) {
  if (n < 2 || !e.dataTransfer.setDragImage) return;
  if (_dragGhostEl) _dragGhostEl.remove();
  _dragGhostEl = document.createElement('div');
  _dragGhostEl.className = 'jdrag-ghost';
  _dragGhostEl.textContent = n + ' jobs';
  document.body.appendChild(_dragGhostEl);
  e.dataTransfer.setDragImage(_dragGhostEl, 14, 12);
  setTimeout(function() {
    if (_dragGhostEl) { _dragGhostEl.remove(); _dragGhostEl = null; }
  }, 0);
}

