// Shared by the dashboard's "Wrapping up" panel and the studio's Uploads panel:
// turns /api/session/{id}/wrap-up-status into rows and a one-word summary.
// Plain script (no modules), like the rest of static/js.

const UPLOAD_STATE_LABELS = {
  uploading: 'Uploading', processing: 'Processing', stalled: 'No response',
  failed: 'Upload failed', idle: 'Done',
};

// 'problem' (someone stalled/failed) outranks 'busy' (someone still sending or
// being processed); otherwise 'idle'.
function summarizeUploadStatus(st) {
  const ps = (st && st.participants) || [];
  const bad = ps.filter(p => p.state === 'stalled' || p.state === 'failed').length;
  const active = ps.filter(p => p.state === 'uploading' || p.state === 'processing').length;
  return { level: bad ? 'problem' : active ? 'busy' : 'idle', active, bad, total: ps.length };
}

// Extra End Session warning for uploads that stopped without finishing (the
// "still uploading" prompts don't cover these). '' when there are none.
function unfinishedUploadNote(participants) {
  const names = (state) => (participants || []).filter(p => p.state === state).map(p => p.participant).join(', ');
  const stalled = names('stalled'), failed = names('failed');
  const notes = [];
  if (stalled) notes.push(`No response from ${stalled} since their upload started — their recording may be incomplete.`);
  if (failed) notes.push(`Upload failed for ${failed}.`);
  return notes.join('\n');
}

function uploadStateText(p) {
  const base = UPLOAD_STATE_LABELS[p.state] || p.state;
  return p.state === 'uploading' && p.fraction != null ? `${base} · ${Math.round(p.fraction * 100)}%` : base;
}

function renderUploadRows(listEl, participants) {
  if (!listEl) return;
  listEl.innerHTML = '';
  for (const p of participants) {
    const li = document.createElement('li');
    li.className = 'wrapup-row';
    li.dataset.state = p.state;
    const name = document.createElement('span');
    name.className = 'wrapup-name';
    name.textContent = p.participant;
    li.appendChild(name);
    if (p.state === 'uploading' && p.fraction != null) {
      const bar = document.createElement('div');
      bar.className = 'wrapup-bar';
      const fill = document.createElement('div');
      fill.style.width = Math.round(p.fraction * 100) + '%';
      bar.appendChild(fill);
      li.appendChild(bar);
    }
    const state = document.createElement('span');
    state.className = 'wrapup-state';
    state.textContent = uploadStateText(p);
    li.appendChild(state);
    listEl.appendChild(li);
  }
}
