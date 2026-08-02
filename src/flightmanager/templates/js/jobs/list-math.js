// ── Pure list math for the jobs panel ─────────────────────────────────────────
//
// No DOM, no network, no Leaflet — the only import is haversineM. Everything
// here decides *what order jobs end up in* or *which jobs a gesture covers*,
// which is exactly the logic whose failure mode is silent: a wrong index does
// not throw, it reorders somebody's flight plan or selects the wrong parcels.
// Keeping it importable in plain Node is what makes tests/js/ possible.

import { haversineM } from '../core/utils.js';

// Move a block of jobs inside an ordered path list.
//
// `ordered`   - the folder's current flight order (array of paths)
// `dragPaths` - the dragged block, in any order
// `targetPath`- the card dropped on, or null for "the folder body" = route end
// `pos`       - 'before' | 'after', relative to targetPath
//
// The block is lifted out (keeping its relative order in `ordered`) and spliced
// back at the drop point, so a non-contiguous selection lands contiguous.
// Returns null when the drop is a no-op or nonsensical, and the caller bails.
export function reorderBlock(ordered, dragPaths, targetPath, pos) {
  var dragged = new Set(dragPaths || []);
  if (!dragged.size) return null;

  var moving = ordered.filter(function(p){ return dragged.has(p); });
  var paths  = ordered.filter(function(p){ return !dragged.has(p); });

  var at = paths.length;                      // no target = append to route end
  if (targetPath) {
    // A drop onto one of the block's own members lands here too: that member
    // was just filtered out of `paths`, so it cannot be found. Both cases mean
    // "no meaningful insertion point", so both bail.
    at = paths.indexOf(targetPath);
    if (at === -1) return null;
    if (pos !== 'before') at += 1;
  }
  paths.splice.apply(paths, [at, 0].concat(moving));
  return paths;
}

// The anchor→target span of an ordered job list, for shift-click selection.
// Works in both directions. Returns null when either end is missing, which the
// caller treats as "no usable anchor" and falls back to a plain single select.
export function rangeSpan(items, anchorPath, targetPath) {
  var to = items.findIndex(function(x){ return x.path === targetPath; });
  if (to < 0) return null;
  var from = anchorPath ? items.findIndex(function(x){ return x.path === anchorPath; }) : -1;
  if (from < 0) return null;
  return items.slice(Math.min(from, to), Math.max(from, to) + 1);
}

// Greedy nearest-neighbour visit order over {path, lat, lng} points. The start
// is the northernmost point (westernmost breaks ties) so the result is stable
// for a given set rather than depending on input order.
export function greedyTSP(pts) {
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

// Same walk, but continuing from an existing route's last takeoff instead of
// picking its own start — used to append unrouted jobs to an existing route.
export function greedyTSPContinue(pts, anchorLat, anchorLng) {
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
