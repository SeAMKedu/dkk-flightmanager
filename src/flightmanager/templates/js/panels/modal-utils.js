// ── Shared modal utilities: open/close, delete, move ────────────────────────

import { apiPost } from '../core/api.js';

// ── The one way a modal is shown or hidden ──────────────────────────────────
//
// Every modal is `<div class="modal"><div id="…-card">…</div></div>`; .open
// drives both the backdrop and the entrance animation (base.css). These two
// functions exist so no caller pokes at style.display or the class name
// directly — two modals used to be opened with an inline `style.display =
// 'flex'`, which bypassed the class entirely and would have skipped the
// animation. Anything that needs a modal goes through here.

export function openModal(id) {
  var el = document.getElementById(id);
  if (el) el.classList.add('open');
}

export function closeModal(id) {
  var el = document.getElementById(id);
  if (el) el.classList.remove('open');
}

// ── Delete confirm modal ──────────────────────────────────────────────────────

var _deleteCb = null;

export function openDeleteModal(message, onConfirm) {
  _deleteCb = onConfirm;
  document.getElementById('delete-msg').textContent = message;
  openModal('delete-modal');
}
export function closeDeleteModal() {
  closeModal('delete-modal');
}
export function confirmDeleteAction() {
  closeDeleteModal();
  var fn = _deleteCb; _deleteCb = null;
  if (fn) fn();
}

// ── Move modal ─────────────────────────────────────────────────────────────────

var _moveCb = null;

export function openMoveModal(title, metas, onMove) {
  _moveCb = onMove;
  document.getElementById('move-title').textContent = title;

  var folderNames = [];
  document.querySelectorAll('.jfolder-name').forEach(function(el) {
    var n = el.textContent.trim(); if (n) folderNames.push(n);
  });

  var body = document.getElementById('move-folders');
  body.innerHTML = '';

  var hasFolder = metas.some(function(m) { return m.folder; });
  if (hasFolder) {
    var rootBtn = document.createElement('button');
    rootBtn.textContent = 'Move to root';
    rootBtn.onclick = function() { closeMoveModal(); if (_moveCb) { var fn = _moveCb; _moveCb = null; fn(null); } };
    body.appendChild(rootBtn);
  }
  folderNames.forEach(function(name) {
    if (metas.length === 1 && metas[0].folder === name) return;
    var btn = document.createElement('button');
    btn.textContent = '→ ' + name;
    btn.onclick = function() { closeMoveModal(); if (_moveCb) { var fn = _moveCb; _moveCb = null; fn(name); } };
    body.appendChild(btn);
  });

  document.getElementById('move-newfolder-input').value = '';
  document.getElementById('move-error').textContent = '';
  document.getElementById('move-error').style.display = 'none';
  openModal('move-modal');
}

export function closeMoveModal() {
  closeModal('move-modal');
}

export function submitNewFolderMove() {
  var name = document.getElementById('move-newfolder-input').value.trim();
  if (!name) return;
  var errEl = document.getElementById('move-error');
  errEl.style.display = 'none';
  function _ok() {
    closeMoveModal();
    if (_moveCb) { var fn = _moveCb; _moveCb = null; fn(name); }
  }
  apiPost('/api/folders', {name: name})
    .then(_ok)
    .catch(function(e) {
      if (e.status === 409) { _ok(); return; }  // folder already exists is fine
      errEl.textContent = e.detail || ('Failed: ' + e.message); errEl.style.display = 'block';
    });
}
