// ── Press-and-hold repeat ─────────────────────────────────────────────────────
//
// Shared by the editor's stepper buttons (route angle, survey speed). One step
// on press, then auto-repeat while held.
//
// The reason this is a shared helper rather than two inline copies: the stop
// events must be watched on the *document*, not on the button. Watching only the
// button leaks a live setInterval whenever the press ends without a mouseup
// reaching it — right-click during the hold (the context menu swallows the
// release, and the pointer never leaves the button so no mouseleave either),
// alt-tab, or a drag that ends off-screen. A leaked repeat keeps mutating a
// flight parameter after the user has moved on, which is how a stuck route-angle
// button kept rotating the strips after leaving the job editor entirely.

// Events that all mean "the press is over", including the ones that fire
// *instead of* a mouseup rather than alongside it.
var _END_EVENTS = [
  "mouseup",
  "touchend",
  "touchcancel",
  "pointercancel",
  "contextmenu",
];

export function bindHoldRepeat(btn, step, opts) {
  if (!btn) return function () {};
  opts = opts || {};
  var delayMs = opts.delayMs != null ? opts.delayMs : 350;
  var intervalMs = opts.intervalMs != null ? opts.intervalMs : 80;

  var holdTimer = null;
  var repeatTimer = null;
  var active = false;

  function watch(on) {
    var fn = on ? document.addEventListener : document.removeEventListener;
    _END_EVENTS.forEach(function (ev) { fn.call(document, ev, stop, true); });
    // Losing the window (alt-tab, another app) also ends the press, and no
    // mouse event will ever arrive to say so.
    (on ? window.addEventListener : window.removeEventListener)('blur', stop);
  }

  function stop() {
    if (!active) return;          // idempotent: several end events can race
    active = false;
    clearTimeout(holdTimer);
    clearInterval(repeatTimer);
    holdTimer = repeatTimer = null;
    watch(false);
    if (opts.onStop) opts.onStop();
  }

  function start(e) {
    if (active) return;
    e.preventDefault();
    active = true;
    watch(true);
    step();
    holdTimer = setTimeout(function () {
      holdTimer = null;
      repeatTimer = setInterval(step, intervalMs);
    }, delayMs);
  }

  // Left button only — a right-click on the button itself must not start a
  // repeat that its own context menu would then strand.
  btn.addEventListener('mousedown', function (e) { if (e.button === 0) start(e); });
  btn.addEventListener('touchstart', start, {passive: false});
  btn.addEventListener('mouseleave', stop);   // dragging off cancels, as before

  return stop;   // callers can force-stop (e.g. when tearing the editor down)
}
