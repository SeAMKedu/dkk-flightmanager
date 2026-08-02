// ── Shared SSE progress watcher ────────────────────────────────────────────────
// One consumer for every /api/*progress* stream: parses JSON, skips keepalives,
// closes on done/error, and reports a dropped connection as an error. Callers
// keep their own UI — this owns only the stream mechanics (the SSE sibling of
// api.js). The /api/events job-change stream stays in event-stream.js: it is
// long-lived and has no done/error terminal states.

export function watchProgress(url, handlers) {
  var es = new EventSource(url);
  es.onmessage = function (ev) {
    var d;
    try { d = JSON.parse(ev.data); } catch { console.error('SSE parse error', ev.data); return; }
    if (d.stage === 'keepalive') return;
    if (d.stage === 'done') {
      es.close();
      if (handlers.onDone) handlers.onDone(d.payload);
    } else if (d.stage === 'error') {
      es.close();
      if (handlers.onError) handlers.onError(d.msg || 'Unknown error');
    } else if (handlers.onProgress) {
      handlers.onProgress(d);
    }
  };
  es.onerror = function () {
    console.error('[sse] connection error', url, 'readyState=' + es.readyState);
    es.close();
    if (handlers.onError) handlers.onError('SSE connection lost (check server terminal for details).');
  };
  return es;
}
