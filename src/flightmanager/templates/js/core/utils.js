// ── Utility helpers ────────────────────────────────────────────────────────────

export function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

export function jobApiUrl(path, suffix) {
  var encoded = path.split('/').map(encodeURIComponent).join('/');
  return '/api/jobs/' + encoded + (suffix || '');
}

// Great-circle distance in metres between two WGS84 points.
export function haversineM(lat1, lon1, lat2, lon2) {
  var R = 6371008.8, rad = Math.PI / 180;
  var dp = (lat2 - lat1) * rad, dl = (lon2 - lon1) * rad;
  var a = Math.sin(dp / 2) * Math.sin(dp / 2)
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
