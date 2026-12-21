// Host-only "Uploads" button + panel in the studio's bottom bar: who is still
// uploading their recording (and how far along), who has finished, and who has
// gone quiet — so the host knows when it is safe to end the session.
// Data comes from GET /api/session/{id}/wrap-up-status, the same endpoint the
// dashboard's wrap-up panel uses (rows rendered by wrapup.js).

let _uploadsTimer = null;
let _uploadsLast = null;
let _uploadsSeen = false;   // true once anything has uploaded (or a recording stopped)

const UPLOADS_POLL_BUSY_MS = 4000;
const UPLOADS_POLL_IDLE_MS = 15000;
const UPLOADS_NUDGE_DELAY_MS = 2000; // give guests a moment to send their first heartbeat

function updateUploadsUi(st) {
  const btn = document.getElementById('btn-uploads');
  const badge = document.getElementById('uploads-badge');
  const summary = summarizeUploadStatus(st);
  if (summary.level !== 'idle') _uploadsSeen = true;
  if (!btn) return;
  btn.style.display = _uploadsSeen ? '' : 'none';
  if (badge) {
    badge.className = 'files-badge uploads-badge ' + summary.level;
    badge.textContent = summary.level === 'busy' ? String(summary.active)
      : summary.level === 'problem' ? '!' : '✓';
  }
  const panel = document.getElementById('uploads-panel');
  if (panel && panel.style.display !== 'none') {
    renderUploadRows(document.getElementById('uploads-list'), st.participants || []);
  }
}

async function pollUploadStatus() {
  clearTimeout(_uploadsTimer);
  let st = null;
  try {
    const r = await _fetchWithTimeout(`/api/session/${SESSION_ID}/wrap-up-status`, {
      headers: { 'X-Host-Token': HOST_TOKEN },
    });
    if (r.ok) st = await r.json();
  } catch (e) { /* transient — the next poll retries */ }
  if (st) { _uploadsLast = st; updateUploadsUi(st); }
  const busy = st && summarizeUploadStatus(st).level !== 'idle';
  _uploadsTimer = setTimeout(pollUploadStatus, (busy || isRecording) ? UPLOADS_POLL_BUSY_MS : UPLOADS_POLL_IDLE_MS);
}

// Called when the host stops a recording: guests start uploading right after,
// so show the button and poll promptly instead of waiting out the idle interval.
function nudgeUploadStatus() {
  _uploadsSeen = true;
  clearTimeout(_uploadsTimer);
  _uploadsTimer = setTimeout(pollUploadStatus, UPLOADS_NUDGE_DELAY_MS);
}

function setupUploadsPanel() {
  const btn = document.getElementById('btn-uploads');
  const panel = document.getElementById('uploads-panel');
  if (!btn || !panel) return;
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const open = panel.style.display !== 'none';
    closeAllPanels();
    if (!open) {
      panel.style.display = 'flex';
      if (_uploadsLast) renderUploadRows(document.getElementById('uploads-list'), _uploadsLast.participants || []);
      pollUploadStatus();
    }
  });
  panel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', () => { panel.style.display = 'none'; });
  pollUploadStatus();
}
