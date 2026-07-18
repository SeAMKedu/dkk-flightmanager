// ── MGRS tiles stat-mode layer ────────────────────────────────────────────────
// Mirror of rtk-stations.js: folder-keyed cache + Leaflet overlay + legend for
// the map-view "MGRS tiles" stat mode. Fetches GET /api/mgrs_tiles (job tiles
// plus neighbours — Sentinel-2 tiles overlap) and outlines each tile in a
// distinct palette colour: job tiles solid + bold label, neighbours dashed.
// Job polygons keep their own colours so borders read against the grid.

import { escHtml } from '../core/utils.js';
import { apiGet } from '../core/api.js';
import { st } from '../core/state.js';

// Distinct hues for MGRS tiles (cycled). Job tiles vs neighbours differ by style.
var _MGRS_PAL = ['#06b6d4','#8b5cf6','#ec4899','#f59e0b','#10b981','#ef4444',
                 '#3b82f6','#84cc16','#f97316','#a855f7','#14b8a6','#eab308'];

var _mgrsLayer = null;                       // Leaflet layer group for tile outlines
var _mgrsCache = { folder: undefined, data: null };  // folder-stable tile data

export function clearMgrsLayer() {
  if (_mgrsLayer) { _mgrsLayer.remove(); _mgrsLayer = null; }
}

function _tileColor(i) { return _MGRS_PAL[i % _MGRS_PAL.length]; }

// Render the legend into *body* and draw the tile overlay (cache-first).
export async function renderMgrsPanel(body) {
  var folder = st.mv.currentFolder;
  if (_mgrsCache.folder === folder && _mgrsCache.data) {
    body.innerHTML = _mgrsLegend(_mgrsCache.data);
    if (_mgrsCache.data.grid_ok) _drawMgrsTiles(_mgrsCache.data.tiles);
    return;
  }
  body.innerHTML = '<div class="mv-st-nodata">Loading tiles…</div>';
  try {
    var url = '/api/mgrs_tiles' + (folder ? '?folder=' + encodeURIComponent(folder) : '');
    var data = await apiGet(url);
    if (st.stat.mode !== 'mgrs') return;  // mode changed while loading
    _mgrsCache = { folder: folder, data: data };
    body.innerHTML = _mgrsLegend(data);
    if (data.grid_ok) _drawMgrsTiles(data.tiles);
  } catch (e) {
    console.error('[mgrs]', e);
    body.innerHTML = '<div class="mv-st-nodata">MGRS tiles unavailable</div>';
  }
}

function _mgrsLegend(data) {
  if (!data.grid_ok || !data.tiles.length) {
    return '<div class="mv-st-nodata">' + escHtml(data.grid_msg || 'MGRS grid not available') + '</div>';
  }
  var r = '<div class="mv-st-div">Job tiles + neighbours</div>';
  data.tiles.forEach(function (t, i) {
    var col = _tileColor(i);
    var note = t.is_job ? (t.job_count + (t.job_count === 1 ? ' job' : ' jobs')) : 'neighbour';
    var swCls = t.is_job ? 'mv-st-sw' : 'mv-st-sw mv-st-sw-nb';
    r += '<div class="mv-st-brow"><span class="' + swCls + '" style="background:' + col
      + '"></span><span class="mv-st-bl">' + escHtml(t.id) + '</span>'
      + '<span class="mv-st-bc">' + note + '</span></div>';
  });
  return r;
}

function _drawMgrsTiles(tiles) {
  import('../map/map-init.js').then(function (m) {
    clearMgrsLayer();
    var grp = L.layerGroup();
    tiles.forEach(function (t, i) {
      if (!t.geometry) return;
      var col = _tileColor(i);
      L.geoJSON(t.geometry, { style: {
        color: col, weight: t.is_job ? 2.5 : 1.5, opacity: 0.95,
        dashArray: t.is_job ? null : '5,5',
        fill: true, fillColor: col, fillOpacity: t.is_job ? 0.14 : 0.05,
      } }).addTo(grp);
      if (t.center) {
        L.marker([t.center[0], t.center[1]], {
          interactive: false,
          icon: L.divIcon({
            className: 'mgrs-tile-label' + (t.is_job ? ' mgrs-job' : ''),
            html: t.id, iconSize: [0, 0],
          }),
        }).addTo(grp);
      }
    });
    grp.addTo(m.map);
    _mgrsLayer = grp;
  });
}
