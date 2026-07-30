// ── Drag-and-drop reordering ──────────────────────────────────────────────────

import { st } from '../core/state.js';
import { jobApiUrl, haversineM } from '../core/utils.js';
import { apiPost, apiPatch } from '../core/api.js';
import { loadJobsList } from './jobs-panel.js';
// Circular — only called at runtime:
import { _mvRefreshRouteData, getMvMode } from '../map/map-view.js';

export async function _finishDrop(group, folderKey, targetPath, pos) {
  // The drag payload is the whole selection (restricted to this folder's
  // routable jobs by jobs-panel's dragstart), so one drop moves N jobs as a
  // contiguous block.
  var dragPaths = st.drag.paths || (st.drag.path ? [st.drag.path] : []);
  if (!dragPaths.length) return;
  var dragged = new Set(dragPaths);
  if (targetPath && dragged.has(targetPath)) return;  // dropped on itself

  var readyJobs = (group.jobs || []).filter(function(j){ return j.takeoff_point_4326 && !j.skipped; });

  // Only already-routed jobs participate in reordering, except the dragged ones:
  // dragging an unrouted job into the route is the explicit gesture that routes
  // it (at the drop position). Other unrouted jobs stay unrouted — otherwise any
  // drag would silently assign every unrouted job an index from its arbitrary
  // saved-at list position.
  var routedJobs = readyJobs.filter(function(j){ return j.sort_order != null || dragged.has(j.path); });
  var ordered = routedJobs.map(function(j){ return j.path; });

  // Lift the dragged block out (keeping its relative order), then splice it back
  // in at the drop point. No target = dropped on the folder body → route end.
  var moving = ordered.filter(function(p){ return dragged.has(p); });
  var paths  = ordered.filter(function(p){ return !dragged.has(p); });
  var at = paths.length;
  if (targetPath) {
    at = paths.indexOf(targetPath);
    if (at === -1) return;
    if (pos !== 'before') at += 1;
  }
  paths.splice.apply(paths, [at, 0].concat(moving));

  try {
    await apiPost('/api/jobs/reorder', {paths: paths});
    await loadJobsList();
    if (getMvMode() && st.mv.currentFolder === folderKey) await _mvRefreshRouteData();
  } catch(e) { console.error('[reorder]', e); }
}

function _greedyTSP(pts) {
  if (pts.length <= 1) return pts.slice();
  var remaining = pts.slice();
  remaining.sort(function(a, b) {
    return b.lat !== a.lat ? b.lat - a.lat : a.lng - b.lng;
  });
  var route = [remaining.shift()];
  while (remaining.length) {
    var last = route[route.length - 1];
    var bestDist = Infinity, bestIdx = 0;
    for (var i = 0; i < remaining.length; i++) {
      var d = haversineM(last.lat, last.lng, remaining[i].lat, remaining[i].lng);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    route.push(remaining.splice(bestIdx, 1)[0]);
  }
  return route;
}

function _greedyTSPContinue(pts, anchorLat, anchorLng) {
  if (!pts.length) return [];
  var remaining = pts.slice();
  var route = [];
  var curLat = anchorLat, curLng = anchorLng;
  while (remaining.length) {
    var bestDist = Infinity, bestIdx = 0;
    for (var i = 0; i < remaining.length; i++) {
      var d = haversineM(curLat, curLng, remaining[i].lat, remaining[i].lng);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    var next = remaining.splice(bestIdx, 1)[0];
    route.push(next);
    curLat = next.lat; curLng = next.lng;
  }
  return route;
}

export function closeRouteConfirmModal() {
  document.getElementById('route-confirm-modal').classList.remove('open');
}

export async function autoSortFolder(group, folderKey) {
  var readyJobs = (group.jobs || []).filter(function(j){ return j.takeoff_point_4326 && !j.skipped; });
  if (readyJobs.length < 2) return;

  var routed   = readyJobs.filter(function(j){ return j.sort_order != null; });
  var unrouted = readyJobs.filter(function(j){ return j.sort_order == null; });

  if (!routed.length) {
    await _doReRouteAll(readyJobs, folderKey);
    return;
  }

  var desc = document.getElementById('route-confirm-desc');
  var btns = document.getElementById('route-confirm-btns');

  desc.textContent = routed.length + ' of ' + readyJobs.length
    + ' jobs already have route positions.'
    + (unrouted.length ? ' ' + unrouted.length + ' are unrouted.' : '');

  btns.innerHTML = '';

  var makeBtn = function(label, cls, fn) {
    var b = document.createElement('button');
    b.className = cls; b.textContent = label;
    b.addEventListener('click', function() { closeRouteConfirmModal(); fn(); });
    btns.appendChild(b);
  };

  makeBtn('↺ Re-route all', 'rcb-reroute', function() {
    _doReRouteAll(readyJobs, folderKey);
  });

  if (unrouted.length) {
    makeBtn('+ Route remaining (' + unrouted.length + ')', 'rcb-remaining', function() {
      _doRouteRemaining(routed, unrouted, folderKey);
    });
  }

  makeBtn('✕ Clear route positions', 'rcb-clear', function() {
    _doClearRoute(routed, folderKey);
  });

  makeBtn('Cancel', 'rcb-cancel', function() {});

  document.getElementById('route-confirm-modal').classList.add('open');
}

async function _doReRouteAll(readyJobs, folderKey) {
  var pts = readyJobs.map(function(j){
    var tp = j.takeoff_point_4326;
    return {path: j.path, lat: tp[1], lng: tp[0]};
  });
  var sorted = _greedyTSP(pts);
  var paths = sorted.map(function(p){ return p.path; });
  try {
    await apiPost('/api/jobs/reorder', {paths: paths});
    await loadJobsList();
    if (getMvMode() && st.mv.currentFolder === folderKey) await _mvRefreshRouteData();
  } catch(e) { console.error('[autosort]', e); }
}

async function _doRouteRemaining(routed, unrouted, folderKey) {
  routed.sort(function(a, b){ return a.sort_order - b.sort_order; });
  var maxSo = routed[routed.length - 1].sort_order;
  var last = routed[routed.length - 1];
  var anchorLat = last.takeoff_point_4326[1];
  var anchorLng = last.takeoff_point_4326[0];

  var pts = unrouted.map(function(j){
    var tp = j.takeoff_point_4326;
    return {path: j.path, lat: tp[1], lng: tp[0]};
  });
  var sorted = _greedyTSPContinue(pts, anchorLat, anchorLng);

  try {
    for (var i = 0; i < sorted.length; i++) {
      await apiPatch(jobApiUrl(sorted[i].path), {sort_order: maxSo + 1 + i});
    }
    await loadJobsList();
    if (getMvMode() && st.mv.currentFolder === folderKey) await _mvRefreshRouteData();
  } catch(e) { console.error('[route-remaining]', e); }
}

async function _doClearRoute(routed, folderKey) {
  try {
    for (var i = 0; i < routed.length; i++) {
      await apiPatch(jobApiUrl(routed[i].path), {sort_order: null});
    }
    await loadJobsList();
    if (getMvMode() && st.mv.currentFolder === folderKey) await _mvRefreshRouteData();
  } catch(e) { console.error('[clear-route]', e); }
}
