// ── Map view (in-place — reuses existing #map, hides #sb) ─────────────────────

import { st } from '../core/state.js';
import { map, editLayers, clearAllLayers, pumpMapResize } from './map-init.js';
import { escHtml, jobApiUrl } from '../core/utils.js';
import { apiGet, apiPost, apiPatch, apiDelete } from '../core/api.js';
import { showError } from '../editor/form-controls.js';
import { loadJobsList, setCardHoverLink } from '../jobs/jobs-panel.js';
import { openDeleteModal, openMoveModal } from '../panels/modal-utils.js';
import { clearTakeoffForMapView, _hideVlos } from '../editor/takeoff.js';
import { getMvStatColor, statModeColorsJobs, statModeDims, clearStatLayers, renderStatPanel } from '../forecast/stat-view.js';
import { ensureRtkData, rtkPopupHtml } from '../forecast/rtk-stations.js';
import { showBatteryTimeline, destroyBatteryTimeline } from '../forecast/battery-timeline.js';
import { showForecastBar, destroyForecastBar, setForecastBarShifted } from '../forecast/forecast-bar.js';
import { hideCesiumView } from '../three-d/cesium-view.js';
import { clearArrowLayer } from '../editor/route-planner.js';
import { drawLaunchSites, clearLaunchSites } from '../forecast/launch-sites.js';
// Circular — only called at runtime:
import { saveEdit } from '../editor/polygon-edit.js';
import { openJob as _openJobFn } from '../jobs/job-ops.js';
import { _updateSelBar, toggleJobSelection, clearSelection, openMergeModal } from '../jobs/multi-select.js';
import { autoSortFolder } from '../jobs/drag-reorder.js';

// Map-view mode lives solely in st._mvMode now (single source of truth, read by
// polygon-edit/measurement/cesium/etc.). getMvMode() exposes it to callers that
// import it; no separate module-level copy to keep in sync. The other shared
// fields (fromEditor, currentFolder, selected, layers) live in st.mv; the
// purely internal handles below stay module-local.
var _mvJobGroup = null;
var _mvHoverPopup = null;
var _mvHoverPath = null;
var _mvHoverTimer = null;
var _mvAllFeatures = [];
var _mvRouteSeq = 0;
var _mvRouteVisible = true;
var _mvDimLayer = null;

export function getMvMode() { return st._mvMode; }

// ── "Where was I?" ───────────────────────────────────────────────────────────
//
// The folder the user was last working in, so a reload comes back to it instead
// of to a blank new-job editor. Written whenever a folder's map is opened or a
// job in it is opened; read once by main.js at startup. '' is the root group
// (whose folder key is null) — it has to round-trip like any other.
var LAST_FOLDER_KEY = 'mv-last-folder';

export function rememberFolder(folder) {
  try { localStorage.setItem(LAST_FOLDER_KEY, folder || ''); } catch { /* private mode */ }
}

export function lastFolder() {
  try { return localStorage.getItem(LAST_FOLDER_KEY) || null; } catch { return null; }
}

// Sidebar slide duration — keep in sync with #sb.mv-hidden's transition in map.css.
var SB_SLIDE_MS = 180;

export function showFolderOnMap(e, folderName) {
  e.stopPropagation();
  openMapView(folderName || null);
}

/**
 * Show the map for one folder (null = the root group).
 * `opts.instant` skips the sidebar slide — used by the startup restore, where
 * animating away an editor the user never asked for would just read as a flash.
 */
export function openMapView(folderFilter, opts) {
  hideCesiumView();
  var instant = !!(opts && opts.instant);
  var folderKey = folderFilter || null;
  var _comingFromEditor = st.mv.fromEditor && st._activeJobFolder === folderKey;
  var _skipFit = _comingFromEditor;
  st.mv.fromEditor = false;

  var folderChanged = st._mvMode && st.mv.currentFolder !== folderKey;
  var wasMv = st._mvMode;          // already on the map: no sidebar slide to follow

  st._mvMode = true;
  st.mv.currentFolder = folderKey;
  rememberFolder(folderKey);
  if (st.editMode) saveEdit();

  clearAllLayers();
  editLayers.clearLayers();
  clearArrowLayer();
  clearTakeoffForMapView();
  _hideVlos();

  var sb = document.getElementById('sb');
  if (instant) sb.style.transition = 'none';    // suppress the slide, then restore the rule
  sb.classList.add('mv-hidden');
  if (instant) { void sb.offsetHeight; sb.style.transition = ''; }
  document.getElementById('legend').classList.add('mv-hidden');
  document.getElementById('sp').classList.add('mv-hidden');
  document.getElementById('mv-right-panel').classList.add('visible');
  if (wasMv || instant) map.invalidateSize(); else pumpMapResize(SB_SLIDE_MS);
  var sel = document.getElementById('mv-stat-mode');
  if (sel) sel.value = st.stat.mode;
  document.querySelectorAll('.jfolder-map-btn').forEach(function(btn) {
    btn.classList.toggle('active', btn.dataset.folder === (folderFilter || ''));
  });

  // Switching to a different folder's map drops the selection (it belonged to
  // the folder we just left). Opening the map on the folder we were already
  // listing keeps it, so a list selection carries onto the map.
  if (folderChanged) clearSelection();
  _mvUpdateSelBar();

  if (!_comingFromEditor) _mvRouteVisible = true;
  var routeBtn = document.getElementById('mv-route-btn');
  if (routeBtn) routeBtn.classList.toggle('active', _mvRouteVisible);

  if (!_mvJobGroup) { _mvJobGroup = L.layerGroup().addTo(map); }
  _mvLoad(folderFilter, _skipFit);
}

export function closeMapView() {
  if (!st._mvMode) return;
  st._mvMode = false;
  st.mv.currentFolder = null;
  clearTimeout(_mvHoverTimer);
  _mvHoverLinked = null;
  setCardHoverLink(null, false);        // no card left lit by a polygon we just dropped
  if (_mvHoverPopup) { map.closePopup(_mvHoverPopup); _mvHoverPopup = null; }
  destroyBatteryTimeline();
  destroyForecastBar();
  clearStatLayers();
  _mvClearLayers();
  _mvHideDim();
  clearLaunchSites(map);
  clearArrowLayer();
  // The selection survives leaving the map — it is the same selection the job
  // list shows. Only the action pill needs re-rendering in list mode.
  _updateSelBar();

  document.getElementById('sb').classList.remove('mv-hidden');
  document.getElementById('legend').classList.remove('mv-hidden');
  document.getElementById('sp').classList.remove('mv-hidden');
  document.getElementById('mv-right-panel').classList.remove('visible');
  document.querySelectorAll('.jfolder-map-btn').forEach(function(btn) { btn.classList.remove('active'); });
  map.closePopup();
  pumpMapResize(SB_SLIDE_MS);   // sidebar slides back in — the map narrows for 180 ms
}

async function _mvLoad(folderFilter, skipFit) {
  try {
    var fc = await apiGet('/api/jobs/geojson');
    _mvAllFeatures = fc.features || [];
    _mvApplyFilter(folderFilter, skipFit);
    _mvDrawRoute();
  } catch(e) { console.error('[mapview]', e); }
}

export async function _mvDrawRoute() {
  clearLaunchSites(map);          // tear down layers + detached zoom/move handlers
  // Sequence guard: _mvDrawRoute is fired from several places that can overlap
  // (e.g. _mvApplyFilter + _mvLoad on open). The async fetch below means a stale
  // call could otherwise create a second, untracked layer group that leaks.
  var seq = ++_mvRouteSeq;
  if (!_mvRouteVisible || !st._mvMode) return;

  // Launch sites: consecutive jobs flown from one parking spot are grouped
  // server-side into a single numbered dot (takeoff centroid) carrying its
  // flight-announcement circle. Hover a dot to see the operating-area radius.
  try {
    var url = '/api/launch_sites'
      + (st.mv.currentFolder ? ('?folder=' + encodeURIComponent(st.mv.currentFolder)) : '');
    var resp = await apiGet(url);
    if (seq !== _mvRouteSeq) return;            // superseded by a newer call
    if (!_mvRouteVisible || !st._mvMode) return;   // state may have changed during await
    drawLaunchSites(map, resp.sites || []);
  } catch (e) {
    console.error('[launch-sites]', e);
  }
}

export function toggleMvRoute() {
  _mvRouteVisible = !_mvRouteVisible;
  var btn = document.getElementById('mv-route-btn');
  if (btn) btn.classList.toggle('active', _mvRouteVisible);
  _mvDrawRoute();
}

export async function _mvRefreshRouteData() {
  try {
    var fc = await apiGet('/api/jobs/geojson');
    _mvAllFeatures = fc.features || [];
    // Rebuild the polygon layers (not just the route dots): each layer's hover
    // popup closes over the feature's properties captured in _mvMakeLayer, so a
    // stale sort_order would otherwise persist in the mouseover after a reorder.
    // _mvApplyFilter recreates the layers (fresh closures) and redraws the route.
    _mvApplyFilter(st.mv.currentFolder, true);
  } catch(e) { console.error('[mv-refresh-route]', e); }
}

function _mvApplyFilter(folderFilter, skipFit) {
  _mvClearLayers();
  var bounds = [];
  var features = _mvAllFeatures.filter(function(f){ return (f.properties.folder || null) === (folderFilter || null); });
  features.forEach(function(f) {
    if (!f.geometry) return;
    var layer = _mvMakeLayer(f);
    if (layer) {
      _mvJobGroup.addLayer(layer);
      st.mv.layers.push({path: f.properties.path, layer: layer, feature: f});
      try { bounds.push(layer.getBounds()); } catch {}
    }
  });
  if (bounds.length && !skipFit) {
    // Clone the first layer's bounds — getBounds() returns the layer's live
    // internal _bounds object, so extending it in place would permanently
    // inflate that layer's bounds to span the whole folder (breaking any later
    // fit-to-that-job).
    var combined = L.latLngBounds(bounds[0].getSouthWest(), bounds[0].getNorthEast());
    bounds.forEach(function(b){ combined.extend(b); });
    map.fitBounds(combined, {padding: [40, 40]});
  }
  _mvDrawRoute();
  // Re-apply selection visuals after the layer rebuild. Selected jobs outside
  // this folder simply have no layer here — they stay selected (the selection is
  // app-wide, not per-folder); loadJobsList() is what prunes deleted paths.
  st.mv.selected.forEach(function(path) {
    mvSetSelStyle(path, true);
    var card = document.querySelector('.jcard[data-path="' + CSS.escape(path) + '"]');
    if (card) card.classList.add('selected');
  });
  showBatteryTimeline(_mvAllFeatures, st.mv.selected, st.mv.currentFolder);
  showForecastBar(st.mv.currentFolder);
  // Prefetch RTK base stations (folder-keyed, cache-first server-side) so the
  // hover popups can show the nearest station synchronously.
  ensureRtkData(st.mv.currentFolder).catch(function(e){ console.error('[rtk]', e); });
  renderStatPanel(st.mv.layers.map(function(item) { return item.feature; }), st.mv.selected);
  if (statModeColorsJobs()) {
    st.mv.layers.forEach(function(item) {
      if (st.mv.selected.has(item.path)) return;
      var c = getMvStatColor(item.feature.properties);
      item.layer.setStyle({color: c, fillColor: c, weight: 2.5, opacity: 1, fillOpacity: 0.30});
    });
  }
  _mvUpdateDim();
}

function _mvClearLayers() {
  st.mv.layers.forEach(function(item){ if (_mvJobGroup) _mvJobGroup.removeLayer(item.layer); });
  st.mv.layers = [];
}

function _mvMakeLayer(feature) {
  var p = feature.properties;
  var color = getMvStatColor(p);
  var dashArray = _mvDash(p);
  var geom = feature.geometry;
  try {
    var coords;
    if (geom.type === 'Polygon') {
      coords = geom.coordinates[0].map(function(c){ return [c[1], c[0]]; });
    } else if (geom.type === 'MultiPolygon') {
      coords = geom.coordinates.map(function(poly){
        return poly[0].map(function(c){ return [c[1], c[0]]; });
      });
    } else { return null; }

    var layer = L.polygon(coords, {
      color: color, weight: 2.5, fillColor: color, fillOpacity: 0.30, dashArray: dashArray,
    });

    if (p.skipped) { layer.setStyle({opacity: 0.35, fillOpacity: 0.07}); }

    layer.on('mouseover', function() {
      clearTimeout(_mvHoverTimer);
      setCardHoverLink(p.path, true);      // light up this job's card in the list
      // Re-entering the same polygon (e.g. after visiting the popup's buttons)
      // keeps the popup where it is instead of re-opening it.
      if (_mvHoverPopup && map.hasLayer(_mvHoverPopup) && _mvHoverPath === p.path) return;
      _mvOpenHoverPopup(layer, p);
    });
    layer.on('mouseout', function() {
      // Released on the same debounce as the popup, so crossing onto the popup
      // and back doesn't blink the card off and on under the cursor.
      _mvHoverTimer = setTimeout(function() {
        setCardHoverLink(p.path, false);
        if (_mvHoverPopup) { map.closePopup(_mvHoverPopup); _mvHoverPopup = null; }
      }, 150);
    });
    layer.on('click', function(e) {
      L.DomEvent.stopPropagation(e);
      _mvToggleSel(p.path);
    });
    layer.on('dblclick', function(e) {
      L.DomEvent.stopPropagation(e);
      mvOpenJob(p.path);
    });
    return layer;
  } catch { return null; }
}

function _mvDash(p) {
  if (p.status === 'failed') return '2, 6';
  if (p.flight_ready === true) return null;
  if (p.needs_review === true) return '10, 5';
  if (p.untouched) return '4, 4';
  return null;
}

// ── Hover-popup placement ────────────────────────────────────────────────────
//
// The popup is placed against the polygon's *drawn outline*, not its bounding
// box. The box alone lies about a lot of real fields: a thin diagonal strip
// fills a box it barely touches, and a field with a notch in its top edge has
// nothing at all under the box's top-centre — which is exactly where the popup
// used to point. Two consequences:
//
//   • the arrow slides along the popup's edge to line up with the extreme point
//     of the silhouette it is pointing at, so it always meets the shape;
//   • when there is no room above or below, the popup goes *beside* the polygon
//     rather than being clamped on top of the thing it describes.
//
// GAP is the clearance between the arrow's point and the polygon; ARROW is how
// far the arrow reaches past the box edge (an 11 px square rotated 45°, so half
// its diagonal) — both properties of the .mv-popup CSS in map.css.
var POPUP_GAP_PX = 6;
var POPUP_ARROW_PX = 8;
var ARROW_INSET_PX = 16;      // keep the arrow clear of the box's rounded corners

// Extreme points of the outline in container pixels. Each carries the cross-axis
// coordinate the arrow lines up with when pointing that way. Walks every ring
// (multipolygons and keep-out holes included).
function _mvOutlineExtremes(layer) {
  var top = null, bottom = null, left = null, right = null;
  (function walk(a) {
    for (var i = 0; i < a.length; i++) {
      if (Array.isArray(a[i])) { walk(a[i]); continue; }
      var p = map.latLngToContainerPoint(a[i]);
      if (!top || p.y < top.y) top = p;
      if (!bottom || p.y > bottom.y) bottom = p;
      if (!left || p.x < left.x) left = p;
      if (!right || p.x > right.x) right = p;
    }
  })(layer.getLatLngs());
  return top ? {top: top, bottom: bottom, left: left, right: right} : null;
}

// Vertical room for a box spanning [x, x+w], given that the forecast bar and the
// battery timeline only constrain it where they actually overlap it.
function _mvVertLimits(x, w, mapRect) {
  var lim = {top: 8, bottom: map.getSize().y - 8};
  var bar = document.getElementById('forecast-bar');
  if (bar && bar.offsetWidth) {
    var br = bar.getBoundingClientRect();
    if (x + w > br.left - mapRect.left && x < br.right - mapRect.left) {
      lim.top = Math.max(lim.top, br.bottom - mapRect.top + 6);
    }
  }
  var bt = document.getElementById('battery-timeline');
  if (bt && bt.offsetWidth && bt.style.display !== 'none') {
    var tr = bt.getBoundingClientRect();
    if (x + w > tr.left - mapRect.left && x < tr.right - mapRect.left) {
      lim.bottom = Math.min(lim.bottom, tr.top - mapRect.top - 6);
    }
  }
  return lim;
}

// Decide where the popup's *box* should sit, point the arrow at the shape, and
// translate the popup there. Positioning by the delta between the measured and
// wanted box means none of Leaflet's own offset/tip/margin geometry has to be
// modelled here — the wanted rect is stated directly in container pixels.
function _mvPlaceHoverPopup(layer) {
  var el = _mvHoverPopup && _mvHoverPopup.getElement();
  var ext = el && _mvOutlineExtremes(layer);
  var wrap = el && el.querySelector('.leaflet-popup-content-wrapper');
  if (!ext || !wrap) return;

  var size = map.getSize();
  var mapRect = map.getContainer().getBoundingClientRect();
  var wr = wrap.getBoundingClientRect();
  var w = wr.width, h = wr.height;

  // An edge scrolled off-screen is not somewhere the popup can sensibly point.
  var pTop = Math.max(ext.top.y, 0), pBottom = Math.min(ext.bottom.y, size.y);
  var pLeft = Math.max(ext.left.x, 0), pRight = Math.min(ext.right.x, size.x);

  var reach = POPUP_GAP_PX + POPUP_ARROW_PX;
  var cx = Math.min(Math.max((pLeft + pRight) / 2 - w / 2, 8), Math.max(8, size.x - w - 8));
  var lim = _mvVertLimits(cx, w, mapRect);
  var mode, left, top;

  if (pTop - reach - h >= lim.top) {                        // above the shape
    mode = 'down'; left = cx; top = pTop - reach - h;
  } else if (pBottom + reach + h <= lim.bottom) {           // below it
    mode = 'up'; left = cx; top = pBottom + reach;
  } else if (pRight + reach + w <= size.x - 8) {            // to its right
    mode = 'left'; left = pRight + reach;
  } else if (pLeft - reach - w >= 8) {                      // to its left
    mode = 'right'; left = pLeft - reach - w;
  } else {                                                  // nowhere clear: clamp
    mode = 'down'; left = cx; top = lim.top;
  }
  var vertical = (mode === 'down' || mode === 'up');
  var aim = mode === 'down' ? ext.top.x : mode === 'up' ? ext.bottom.x
          : mode === 'left' ? ext.right.y : ext.left.y;

  // Beside the shape, centre the box on the point it aims at rather than on the
  // shape's middle: a long field's extreme side point can sit hundreds of pixels
  // from its centre, which would strand the arrow clamped at a box corner. Above
  // and below stay centred on the shape — there the arrow has the box's full
  // width to travel and staying centred reads better for ordinary fields.
  if (!vertical) {
    var vlim = _mvVertLimits(left, w, mapRect);
    top = Math.min(Math.max(aim - h / 2, vlim.top), Math.max(vlim.top, vlim.bottom - h));
  }

  // Slide the arrow along its edge to meet that point, and where the edge isn't
  // long enough to reach it, slide the box after it too — as far as the view
  // allows. An ordinary field never gets that far (its extreme point is well
  // within half a popup of its centre), so the popup stays centred on the shape;
  // it is the notched and diagonal ones, whose extreme point can be a whole
  // popup-width off centre, that would otherwise be left pointing at open map.
  var maxOff = Math.max(0, (vertical ? w : h) / 2 - ARROW_INSET_PX);
  var centre = vertical ? left + w / 2 : top + h / 2;
  var over = (aim - centre) - Math.min(Math.max(aim - centre, -maxOff), maxOff);
  if (over !== 0) {
    if (vertical) {
      left = Math.min(Math.max(left + over, 8), Math.max(8, size.x - w - 8));
      centre = left + w / 2;
    } else {
      var lim2 = _mvVertLimits(left, w, mapRect);
      top = Math.min(Math.max(top + over, lim2.top), Math.max(lim2.top, lim2.bottom - h));
      centre = top + h / 2;
    }
  }
  var tipPos = Math.min(Math.max(aim - centre, -maxOff), maxOff);

  el.classList.remove('arr-up', 'arr-down', 'arr-left', 'arr-right');
  el.classList.add('arr-' + mode);
  el.style.setProperty('--tip-pos', Math.round(tipPos) + 'px');

  var dx = left - (wr.left - mapRect.left), dy = top - (wr.top - mapRect.top);
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    var cur = map.latLngToContainerPoint(_mvHoverPopup.getLatLng());
    _mvHoverPopup.setLatLng(map.containerPointToLatLng([cur.x + dx, cur.y + dy]));
  }
}

function _mvOpenHoverPopup(layer, p) {
  if (_mvHoverPopup) { map.closePopup(_mvHoverPopup); _mvHoverPopup = null; }
  var statusChip = p.flight_ready === true ? '<span style="color:#4ade80">✓ Ready</span>'
    : p.needs_review === true ? '<span style="color:#fb923c">⚠ Review</span>'
    : p.untouched ? '<span style="color:#64748b">New</span>' : '<span>—</span>';
  var _ic = function(id, col) {
    return '<svg class="mv-ic"' + (col ? ' style="color:' + col + ';opacity:1"' : '') + '><use href="#' + id + '"/></svg>';
  };
  var areaLostHtml = '';
  if (p.area_lost_pct != null && Math.abs(p.area_lost_pct) >= 0.05) {
    var sign = p.area_lost_pct > 0 ? '−' : '+';
    var col  = p.area_lost_pct > 0 ? '#fb923c' : '#4ade80';
    areaLostHtml = ' <span style="color:' + col + '">' + sign + Math.abs(p.area_lost_pct).toFixed(1) + '%</span>';
  }
  var _stat = function(content) { return '<span style="white-space:nowrap">' + content + '</span>'; };
  var flightParts = [];
  if (p.area_ha != null)        flightParts.push(_stat(_ic('ic-area') + ' ' + p.area_ha.toFixed(1) + ' ha' + areaLostHtml));
  if (p.waypoint_mode && p.adv_min_height_m != null && p.adv_max_height_m != null)
    flightParts.push(_stat(_ic('ic-altitude') + ' ' + Math.round(p.adv_min_height_m) + '–' + Math.round(p.adv_max_height_m) + ' m'));
  else if (p.height_m != null)
    flightParts.push(_stat(_ic('ic-altitude') + ' ' + p.height_m.toFixed(0) + ' m'));
  if (p.strip_speed_ms != null) flightParts.push(_stat(_ic('ic-gauge') + ' ' + (p.strip_speed_ms * 3.6).toFixed(1) + ' km/h'));
  if (p.flight_time_min != null) flightParts.push(_stat(_ic('ic-timer') + ' ' + Math.round(p.flight_time_min) + ' min'));
  if (p.over_one_battery)       flightParts.push(_stat(_ic('ic-battery-warn', '#fb923c') + ' <span style="color:#fb923c">2+ bat</span>'));
  var flightInfo = flightParts.join('<span style="color:#475569"> · </span>');
  var photoInfo = p.photo_count != null ? _stat(_ic('ic-camera') + ' ' + p.photo_count + ' photos') : '';
  var routeIndex = (p.route_index != null)
    ? '<span style="display:inline-flex;align-items:center;justify-content:center;background:#f59e0b;color:#000;font-size:9px;font-weight:700;width:16px;height:16px;border-radius:50%;border:1.5px solid rgba(255,255,255,0.25);box-shadow:0 1px 2px rgba(0,0,0,.5);vertical-align:middle;line-height:1;flex-shrink:0">' + p.route_index + '</span>'
    : '';
  var skipLabel = p.skipped ? '⊘ Unskip' : '⊘ Skip';
  // RTK line: stations within range of the takeoff (or polygon centre), or the
  // nearest one. Empty string until the folder's station data has loaded.
  var rtkRef = null;
  if (p.takeoff_point_4326) rtkRef = [p.takeoff_point_4326[1], p.takeoff_point_4326[0]];
  else { try { var cc = layer.getBounds().getCenter(); rtkRef = [cc.lat, cc.lng]; } catch {} }
  var rtkHtml = rtkPopupHtml(st.mv.currentFolder, rtkRef);
  // Three blocks — identity, stats, actions — so the CSS can rule them off from
  // each other. The stats block is omitted entirely when a job has none of them
  // (an untouched skeleton), rather than leaving a divider over empty space.
  var statRows = (flightInfo ? '<div class="mv-tt-flight">' + flightInfo + '</div>' : '')
    + (photoInfo ? '<div class="mv-tt-flight">' + photoInfo + '</div>' : '')
    + rtkHtml;
  var html = '<div class="mv-tt-inner">'
    + '<div class="mv-tt-head">'
    + '<div class="mv-tt-name">' + (p.skipped ? '⊘ ' : '') + escHtml(p.name)
    + (p.folder ? ' <span class="mv-tt-folder">(' + escHtml(p.folder) + ')</span>' : '') + '</div>'
    + '<div class="mv-tt-meta">' + (routeIndex ? routeIndex + ' · ' : '') + statusChip + (p.skipped ? ' · <span style="color:#94a3b8">skipped</span>' : '') + '</div>'
    + '</div>'
    + (statRows ? '<div class="mv-tt-body">' + statRows + '</div>' : '')
    + '<div class="mv-tt-actions">'
    + '<button onclick="mvToggleSkip(\'' + escHtml(p.path) + '\',' + !!p.skipped + ')">' + skipLabel + '</button>'
    + '<button class="mv-tt-del" onclick="mvDeleteJob(\'' + escHtml(p.path) + '\',\'' + escHtml(p.name) + '\')">✕ Delete</button>'
    + '</div></div>';
  // Opens roughly on the shape and is moved into place by _mvPlaceHoverPopup
  // before the browser paints, so the initial spot only has to be close enough
  // for the measurement — the offset/tip geometry is no longer load-bearing.
  _mvHoverPopup = L.popup({
    closeButton: false, minWidth: 160, className: 'mv-popup',
    autoClose: false, closeOnClick: true, autoPan: false, offset: [0, 0]
  }).setLatLng(layer.getBounds().getCenter()).setContent(html).openOn(map);
  _mvHoverPath = p.path;
  _mvPlaceHoverPopup(layer);
  setTimeout(function() {
    var el = _mvHoverPopup && _mvHoverPopup.getElement();
    if (!el) return;
    el.addEventListener('mouseenter', function() { clearTimeout(_mvHoverTimer); });
    el.addEventListener('mouseleave', function() {
      if (_mvHoverPopup) { map.closePopup(_mvHoverPopup); _mvHoverPopup = null; }
    });
  }, 30);
}

export function mvOpenJob(path) {
  map.closePopup();
  closeMapView();
  _openJobFn(path);
}

export async function mvToggleSkip(path, currentSkipped) {
  try {
    await apiPatch(jobApiUrl(path), {skipped: !currentSkipped});
    if (_mvHoverPopup) { map.closePopup(_mvHoverPopup); _mvHoverPopup = null; }
    try {
      _mvAllFeatures = (await apiGet('/api/jobs/geojson')).features || [];
      _mvApplyFilter(st.mv.currentFolder, true);
    } catch { /* geojson refresh best-effort */ }
    loadJobsList();
  } catch(e) { showError(e.detail || ('Failed: ' + e.message)); }
}

export function mvDeleteJob(path, name) {
  map.closePopup();
  if (_mvHoverPopup) { _mvHoverPopup = null; }
  openDeleteModal('Delete "' + name + '"? This cannot be undone.', async function() {
    try {
      await apiDelete(jobApiUrl(path));
      st.mv.layers = st.mv.layers.filter(function(item) {
        if (item.path === path) { _mvJobGroup.removeLayer(item.layer); return false; }
        return true;
      });
      _mvAllFeatures = _mvAllFeatures.filter(function(f){ return f.properties.path !== path; });
      if (st._activeJob === path) { st._activeJob = null; st._activeJobFolder = null; }
      loadJobsList();
    } catch(e) { showError(e.detail || ('Delete failed: ' + e.message)); }
  });
}

function _mvUpdateDim() {
  if (statModeDims() && st._mvMode) { _mvShowDim(); } else { _mvHideDim(); }
}

function _mvShowDim() {
  if (_mvDimLayer) return;
  if (!map.getPane('mvDimPane')) {
    map.createPane('mvDimPane').style.zIndex = 300;
  }
  _mvDimLayer = L.rectangle([[-90, -180], [90, 180]], {
    pane: 'mvDimPane', stroke: false, fillColor: '#000', fillOpacity: 0.30, interactive: false,
  }).addTo(map);
}

function _mvHideDim() {
  if (_mvDimLayer) { map.removeLayer(_mvDimLayer); _mvDimLayer = null; }
}

// Paint one job's polygon as selected / unselected. This is the map half of
// multi-select.js's selection painter — it never touches the selection Set, so
// list clicks and map clicks reach the same highlight through one code path.
// The full resting style for one polygon: colour and weight by selection, then
// the skipped fade on top. Both painters below go through it so "unhighlight"
// can't drift from how the layer was drawn in the first place.
function _mvBaseStyle(item, selected) {
  var p = item.feature.properties;
  var c = selected ? '#f59e0b' : getMvStatColor(p);
  var s = {color: c, fillColor: c, weight: selected ? 4 : 2.5, opacity: 1, fillOpacity: 0.30};
  if (p.skipped) { s.opacity = 0.35; s.fillOpacity = 0.07; }
  return s;
}

export function mvSetSelStyle(path, selected) {
  var item = st.mv.layers.find(function(i){ return i.path === path; });
  if (!item) return;
  item.layer.setStyle(_mvBaseStyle(item, selected));
  if (_mvHoverLinked === path) item.layer.setStyle(_MV_HOVER_STYLE);  // keep the emphasis
}

// Hover link: emphasise one polygon without touching the selection. Used from
// both ends — the job card's hover (jobs-panel.js) and the polygon's own — so
// pointing at either half lights up the other.
var _MV_HOVER_STYLE = {weight: 5, opacity: 1, fillOpacity: 0.45};
var _mvHoverLinked = null;

export function mvSetHoverStyle(path, on) {
  if (!on && _mvHoverLinked !== path) return;         // a stale leave, already replaced
  _mvHoverLinked = on ? path : null;
  var item = st.mv.layers.find(function(i){ return i.path === path; });
  if (!item) return;
  if (on) { item.layer.setStyle(_MV_HOVER_STYLE); item.layer.bringToFront(); }
  else { item.layer.setStyle(_mvBaseStyle(item, st.mv.selected.has(path))); }
}

// Meta the bulk actions need (name/folder/untouched) for a job selected by
// clicking its polygon — the map's equivalent of a job card.
function _mvMeta(item) {
  var p = item.feature.properties;
  return {path: p.path, name: p.name, folder: p.folder, untouched: p.untouched,
          takeoff_point_4326: p.takeoff_point_4326, skipped: p.skipped};
}

// Clicking a polygon toggles it (additive picking is the natural map gesture),
// writing through the shared selection so the job card highlights too.
export function _mvToggleSel(path) {
  var item = st.mv.layers.find(function(i){ return i.path === path; });
  if (!item) return;
  toggleJobSelection(_mvMeta(item), !st.mv.selected.has(path));
  if (st.mv.selected.size === 1 && st.mv.selected.has(path)) {
    var card = document.querySelector('.jcard[data-path="' + CSS.escape(path) + '"]');
    if (card) card.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  }
}

// Select every given job path that isn't already selected (used by launch-site
// dot clicks to select all jobs flown from that parking spot).
export function mvSelectPaths(paths) {
  (paths || []).forEach(function(p) {
    if (!st.mv.selected.has(p)) _mvToggleSel(p);
  });
}

// Zoom/pan to fit the combined bounds of the given job paths' polygons (plus
// their takeoff points). Used by launch-site dot clicks so the whole site's
// jobs land in view together, mirroring the single-job zoom from stat-panel
// and battery-timeline clicks. Callers can cap maxZoom (e.g. launch sites stay
// below their own detail-view threshold so the fit doesn't flip the dot into
// per-job takeoff circles).
export function mvFitPaths(paths, maxZoom) {
  // Accumulate into a fresh LatLngBounds — never extend a layer's getBounds()
  // in place (it is the layer's live internal _bounds; mutating it would
  // permanently inflate that job's bounds).
  var combined = null;
  (paths || []).forEach(function(p) {
    var item = st.mv.layers.find(function(i){ return i.path === p; });
    if (!item) return;
    try {
      var b = item.layer.getBounds();
      if (!b.isValid()) return;
      if (!combined) combined = L.latLngBounds(b.getSouthWest(), b.getNorthEast());
      else combined.extend(b);
      var tp = item.feature && item.feature.properties.takeoff_point_4326;
      if (tp) combined.extend([tp[1], tp[0]]);
    } catch {}
  });
  if (combined) map.fitBounds(combined, {padding: [60, 60], maxZoom: maxZoom != null ? maxZoom : 17});
}

export function mvClearSel() { clearSelection(); }

export function _mvUpdateSelBar() {
  var n = st.mv.selected.size;
  document.getElementById('mv-actions').classList.toggle('visible', st._mvMode && n > 0);
  setForecastBarShifted(st._mvMode && n > 0);
  document.getElementById('mv-sel-count').textContent = n + ' selected';
  document.getElementById('mv-merge-btn').disabled = n < 2;
  var openBtn = document.getElementById('mv-open-btn');
  if (openBtn) {
    openBtn.style.display = n === 1 ? '' : 'none';
    if (n === 1) openBtn.dataset.path = Array.from(st.mv.selected)[0];
  }
  showBatteryTimeline(_mvAllFeatures, st.mv.selected, st.mv.currentFolder);
  renderStatPanel(st.mv.layers.map(function(item) { return item.feature; }), st.mv.selected);
}

export function mvMerge() {
  // The selection is already the shared one (polygon clicks store the same meta
  // a job card would), so merging from the map is just: leave the map, ask.
  closeMapView();
  openMergeModal();
}

export function mvBulkMove() {
  var paths = Array.from(st.mv.selected);
  var metas = paths.map(function(path) {
    var item = st.mv.layers.find(function(i){ return i.path === path; });
    return item ? {path: path, name: item.feature.properties.name, folder: item.feature.properties.folder} : null;
  }).filter(Boolean);
  if (!metas.length) return;
  var title = metas.length === 1 ? 'Move "' + metas[0].name + '"' : 'Move ' + metas.length + ' Jobs';
  openMoveModal(title, metas, async function(dest) {
    for (var i = 0; i < metas.length; i++) {
      try {
        await apiPost(jobApiUrl(metas[i].path, '/move'), {folder: dest});
      } catch(e) { showError(e.detail || ('Move failed: ' + e.message)); }
    }
    mvClearSel();
    await loadJobsList();
    openMapView(dest);
  });
}

export function mvBulkDelete() {
  var n = st.mv.selected.size;
  if (!n) return;
  var msg = 'Delete ' + n + ' selected job' + (n > 1 ? 's' : '') + '? This cannot be undone.';
  openDeleteModal(msg, async function() {
    var paths = Array.from(st.mv.selected);
    for (var i = 0; i < paths.length; i++) {
      try {
        await apiDelete(jobApiUrl(paths[i]));
        _mvAllFeatures = _mvAllFeatures.filter(function(f){ return f.properties.path !== paths[i]; });
        st.mv.layers = st.mv.layers.filter(function(item) {
          if (item.path === paths[i]) { if (_mvJobGroup) _mvJobGroup.removeLayer(item.layer); return false; }
          return true;
        });
      } catch(e) { showError('Delete failed: ' + e.message); }
    }
    mvClearSel();
    loadJobsList();
  });
}

// Called by stat-view.js to pan to a job
export function _mvStatJobClickInternal(path) {
  var item = st.mv.layers.find(function(i) { return i.path === path; });
  if (!item) return;
  try { map.fitBounds(item.layer.getBounds(), {padding: [60, 60], maxZoom: 16}); } catch {}
  if (!st.mv.selected.has(path)) _mvToggleSel(path);
}

// Called by stat-view.js when stat mode changes
export function _onStatModeChangeInternal(_mode) {
  renderStatPanel(st.mv.layers.map(function(item) { return item.feature; }), st.mv.selected);
  st.mv.layers.forEach(function(item) {
    if (st.mv.selected.has(item.path)) return;
    var c = getMvStatColor(item.feature.properties);
    item.layer.setStyle({color: c, fillColor: c, weight: 2.5, opacity: 1, fillOpacity: 0.30});
  });
  _mvUpdateDim();
}

// Set st.mv.fromEditor flag (called by job-ops when closing a job to go back to map)

export async function mvAutoRoute() {
  var folderKey = st.mv.currentFolder;
  var features = _mvAllFeatures.filter(function(f){ return (f.properties.folder || null) === folderKey; });
  var group = { jobs: features.map(function(f){ return f.properties; }) };
  await autoSortFolder(group, folderKey);
}
