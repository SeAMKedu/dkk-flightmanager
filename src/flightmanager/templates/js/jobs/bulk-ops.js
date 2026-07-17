// ── Bulk move / KML export / Google Maps / export route / bulk delete ──────────

import { st } from '../core/state.js';
import { jobApiUrl } from '../core/utils.js';
import { apiGet, apiPost, apiDelete } from '../core/api.js';
import { showError } from '../editor/form-controls.js';
import { loadJobsList, _jobsCache } from './jobs-panel.js';
import { _selectedJobs, _selectedMeta, clearSelection, openMergeModal } from './multi-select.js';
import { closeCardMenu } from './card-menu.js';
import { openDeleteModal, openMoveModal } from '../panels/modal-utils.js';
import { clearActiveJob } from './job-ops.js';
// Circular — only called at runtime:
import { getMvMode, mvMerge, mvBulkMove, mvBulkDelete, mvClearSel } from '../map/map-view.js';
import { setForecastBarPdf } from '../forecast/forecast-bar.js';
import { launchSiteNavPoints, launchSitePoints } from '../forecast/launch-sites.js';

export function bulkMove() {
  if (!_selectedJobs.size) return;
  closeCardMenu();
  var metas = Array.from(_selectedMeta.values());
  var title = metas.length === 1 ? 'Move "' + metas[0].name + '"' : 'Move ' + metas.length + ' Jobs';
  openMoveModal(title, metas, function(toFolder) { _bulkMoveToFolder(toFolder, metas); });
}

async function _bulkMoveToFolder(toFolder, metas) {
  for (var i = 0; i < metas.length; i++) {
    var j = metas[i];
    try {
      var data = await apiPost(jobApiUrl(j.path, '/move'), {folder: toFolder});
      if (st._activeJob === j.path) { st._activeJob = data.path; st._activeJobFolder = data.folder || null; }
    } catch(err) { showError('Move failed for ' + j.name + ': ' + (err.detail || err.message)); }
  }
  clearSelection();
  await loadJobsList();
}

async function _loadSelectedJobs() {
  var paths = getMvMode() ? Array.from(st.mv.selected) : Array.from(_selectedJobs);
  if (!paths.length) return null;
  // route_index is a list-shaped/computed field (job_store.attach_route_index),
  // not part of a single job's job_params.json — read it from the jobs cache.
  var riByPath = {};
  _jobsCache.forEach(function(j){ riByPath[j.path] = j.route_index; });
  var jobs = [];
  for (var i = 0; i < paths.length; i++) {
    try {
      var data = await apiGet(jobApiUrl(paths[i]));
      jobs.push({path: paths[i], params: data.params, route_index: riByPath[paths[i]]});
    } catch { /* skip */ }
  }
  if (!jobs.length) return null;
  jobs.sort(function(a, b) {
    var riA = a.route_index, riB = b.route_index;
    var tierA = riA != null ? 0 : 1;
    var tierB = riB != null ? 0 : 1;
    if (tierA !== tierB) return tierA - tierB;
    if (riA != null && riB != null) return riA - riB;
    return 0;
  });
  paths = jobs.map(function(j){ return j.path; });
  return {paths: paths, jobs: jobs};
}

var _pdfBusy = false;

function _ppShow() {
  var el = document.getElementById('pdf-progress');
  if (el) { el.classList.remove('hidden'); _ppSet(0, 'Starting'); }
  setForecastBarPdf(true);
}
function _ppSet(pct, msg) {
  var f = document.getElementById('pp-fill');
  var m = document.getElementById('pp-msg');
  if (f && typeof pct === 'number') f.style.width = Math.max(3, Math.min(100, pct)) + '%';
  if (m && msg != null) m.textContent = msg;
}
function _ppHide() {
  var el = document.getElementById('pdf-progress');
  if (el) el.classList.add('hidden');
  setForecastBarPdf(false);
}

// Stream a report job's SSE progress into the overlay, then download the PDF.
function _streamReport(jobId, fileName) {
  return new Promise(function(resolve, reject) {
    var es = new EventSource('/api/report/progress/' + jobId);
    es.onmessage = async function(ev) {
      var d; try { d = JSON.parse(ev.data); } catch { return; }
      if (d.stage === 'keepalive') return;
      if (d.stage === 'error') { es.close(); reject(new Error(d.msg || 'generation error')); return; }
      if (d.stage === 'done') {
        es.close(); _ppSet(100, 'Downloading');
        try {
          var r = await fetch('/api/report/result/' + jobId);
          if (!r.ok) { reject(new Error('result HTTP ' + r.status)); return; }
          var blob = await r.blob();
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url; a.download = fileName; a.click();
          URL.revokeObjectURL(url);
          resolve();
        } catch (e) { reject(e); }
        return;
      }
      if (typeof d.pct === 'number') _ppSet(d.pct, d.msg || '');
    };
    es.onerror = function() { es.close(); reject(new Error('progress stream lost')); };
  });
}

export async function exportPdf() {
  if (_pdfBusy) return;                       // one generation at a time
  _pdfBusy = true;                            // claim before any await
  _ppShow();
  try {
    var result = await _loadSelectedJobs();
    if (!result) return;
    var paths = result.paths;
    var folders = new Set(paths.map(function(p){ var s = p.indexOf('/'); return s >= 0 ? p.slice(0, s) : null; }));
    var folder = (folders.size === 1) ? Array.from(folders)[0] : null;
    var today = new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD, local
    var fileName = today + '_' + (paths.length === 1 ? paths[0].split('/').pop() : (folder || 'jobs')) + '.pdf';

    var start = await apiPost('/api/report/start', {paths: paths, folder: folder});
    await _streamReport(start.job_id, fileName);
  } catch (e) {
    showError('PDF generation failed: ' + (e && e.message ? e.message : e));
  } finally {
    _pdfBusy = false;
    _ppHide();
  }
}

export async function exportKml() {
  var result = await _loadSelectedJobs();
  if (!result) return;
  var paths = result.paths;

  // At overview zoom the map collapses jobs into launch sites; export those
  // centroids as the launch markers instead of per-job takeoffs (zoomed-in /
  // launch layer off → per-job takeoffs, the build_jobs_kml default).
  var body = {paths: paths};
  var launchPts = launchSitePoints(paths);
  if (launchPts) body.launch_points = launchPts;

  var r = await fetch('/api/export/kml', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)
  });
  if (!r.ok) { showError('KML export failed (HTTP ' + r.status + ')'); return; }
  var kmlText = await r.text();

  var folders = new Set(paths.map(function(p){ var s = p.indexOf('/'); return s >= 0 ? p.slice(0, s) : null; }));
  var fileName = (folders.size === 1 && Array.from(folders)[0] !== null)
    ? 'dkk-' + Array.from(folders)[0] + '.kml'
    : 'dkk-jobs.kml';

  var blob = new Blob([kmlText], {type: 'application/vnd.google-earth.kml+xml'});
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = fileName; a.click();
  URL.revokeObjectURL(url);
}

export async function openGoogleMaps() {
  var result = await _loadSelectedJobs();
  if (!result) return;
  var jobs = result.jobs;

  // At overview zoom the map collapses jobs into launch sites (one parking spot
  // per consecutive-flight-order group); navigate to those centroids so the
  // route matches what's drawn and more jobs fit under Google's ~10-stop cap.
  // Zoomed into per-job detail (or launch-site layer off) → per-job takeoffs.
  var navPoints = launchSiteNavPoints(result.paths);
  if (!navPoints) {
    navPoints = [];
    jobs.forEach(function(job) {
      var tp = job.params.takeoff_point_4326;
      if (tp) navPoints.push(tp[1] + ',' + tp[0]);
    });
  }

  if (navPoints.length === 1) {
    window.open('https://www.google.com/maps/search/?api=1&query=' + navPoints[0], '_blank');
  } else if (navPoints.length >= 2) {
    var pts = navPoints.slice(0, 10);
    window.open('https://www.google.com/maps/dir/' + pts.join('/'), '_blank');
  }
}

var _exportRouteExampleJob = null;  // first selected job, for the live filename preview

export async function exportRoute() {
  var modal = document.getElementById('export-route-modal');
  var desc  = document.getElementById('export-route-desc');
  var err   = document.getElementById('export-route-error');
  var n = (getMvMode() ? st.mv.selected : _selectedJobs).size;
  if (!n) { showError('Select one or more jobs to export.'); return; }
  desc.textContent = 'Copies .kmz and homes KML for the ' + n + ' selected route job'
    + (n !== 1 ? 's' : '') + ' to a folder on disk.';
  err.style.display = 'none';
  document.getElementById('export-route-dest').value = '';
  var today = new Date();
  document.getElementById('export-route-date').value =
    today.getFullYear().toString()
    + String(today.getMonth() + 1).padStart(2, '0')
    + String(today.getDate()).padStart(2, '0');
  document.getElementById('export-route-numbered').checked = true;
  document.getElementById('export-route-prefix').value = '';
  document.getElementById('export-route-suffix').value = '';
  modal.classList.add('open');
  setTimeout(function(){ document.getElementById('export-route-dest').focus(); }, 50);

  _exportRouteExampleJob = null;
  updateExportRouteExample();
  var result = await _loadSelectedJobs();
  if (result && result.jobs.length) _exportRouteExampleJob = result.jobs[0];
  updateExportRouteExample();
}

// Best-effort filename preview for the first selected job. Padding is guessed
// from that job's own index (server-authoritative rule is the folder's max
// route_index >= 100) — close enough for a live example, not load-bearing.
export function updateExportRouteExample() {
  var el = document.getElementById('export-route-example');
  if (!el) return;
  if (!_exportRouteExampleJob) { el.textContent = ''; return; }
  var date = document.getElementById('export-route-date').value.trim();
  var numbered = document.getElementById('export-route-numbered').checked;
  var prefix = document.getElementById('export-route-prefix').value || '';
  var suffix = document.getElementById('export-route-suffix').value || '';
  var name = (_exportRouteExampleJob.params && _exportRouteExampleJob.params.job_name)
    || _exportRouteExampleJob.path.split('/').pop();
  var ri = _exportRouteExampleJob.route_index;

  var head = '';
  if (date) head += date + '-';
  if (numbered && ri != null) head += String(ri).padStart(ri >= 100 ? 3 : 2, '0') + '-';
  el.textContent = head + prefix + name + suffix + '.kmz';
}

export function closeExportRouteModal() {
  document.getElementById('export-route-modal').classList.remove('open');
}

export async function submitExportRoute() {
  var dest = document.getElementById('export-route-dest').value.trim();
  var err  = document.getElementById('export-route-error');
  var btn  = document.getElementById('export-route-submit');
  if (btn.disabled) return;  // guard against double-submit while a run is in flight
  if (!dest) { err.textContent = 'Please enter a destination path.'; err.style.display = 'block'; return; }
  err.style.display = 'none';

  // Disable immediately so the button can't be re-pressed while we work.
  btn.disabled = true;
  btn.textContent = 'Exporting…';

  var result = await _loadSelectedJobs();
  if (!result) {
    err.textContent = 'No jobs selected.'; err.style.display = 'block';
    btn.disabled = false; btn.textContent = 'Export';
    return;
  }

  var body = {
    dest_dir: dest,
    paths: result.paths,
    prefix_date: document.getElementById('export-route-date').value.trim() || null,
    number_by_route: document.getElementById('export-route-numbered').checked,
    prefix: document.getElementById('export-route-prefix').value || '',
    suffix: document.getElementById('export-route-suffix').value || '',
  };

  try {
    var data = await apiPost('/api/export-route', body);
    var excl = data.excluded || {skipped: 0, no_takeoff: 0};
    var exclTotal = excl.skipped + excl.no_takeoff;
    // Keep the button disabled and show success — the modal auto-closes shortly.
    var msg = '✓ ' + data.copied + ' file' + (data.copied !== 1 ? 's' : '') + ' copied';
    if (exclTotal) msg += ' · ' + exclTotal + ' job' + (exclTotal !== 1 ? 's' : '') + ' excluded';
    btn.textContent = msg;
    setTimeout(function() {
      closeExportRouteModal();
      btn.disabled = false; btn.textContent = 'Export';  // reset for next open
    }, 1800);
  } catch(e) {
    err.textContent = e.detail || ('Export failed: ' + e.message);
    err.style.display = 'block';
    btn.disabled = false; btn.textContent = 'Export';
  }
}

export function bulkDelete() {
  var n = _selectedJobs.size;
  if (!n) return;
  var msg = 'Delete ' + n + ' selected job' + (n > 1 ? 's' : '') + '? This cannot be undone.';
  openDeleteModal(msg, async function() {
    var metas = Array.from(_selectedMeta.values());
    for (var i = 0; i < metas.length; i++) {
      var j = metas[i];
      try {
        await apiDelete(jobApiUrl(j.path));
        if (st._activeJob === j.path) {
          clearActiveJob();
          import('../editor/form-controls.js').then(function(m){ m._doNewJob(); });
        }
      } catch(err) { showError(err.detail || ('Delete failed: ' + err.message)); }
    }
    clearSelection();
    await loadJobsList();
  });
}

export function unifiedMerge()      { if (getMvMode()) { mvMerge(); }       else { openMergeModal(); } }
export function unifiedBulkMove()   { if (getMvMode()) { mvBulkMove(); }    else { bulkMove(); } }
export function unifiedBulkDelete() { if (getMvMode()) { mvBulkDelete(); }  else { bulkDelete(); } }
export function unifiedClearSel()   { if (getMvMode()) { mvClearSel(); }    else { clearSelection(); } }
