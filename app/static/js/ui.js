// ── Tile state ───────────────────────────────────────────────────────────────

const hiddenVideoTiles = new Set(); // tile.id values whose video is hidden
let _dragSrcTileId = null;

// ── Audio waveform state ─────────────────────────────────────────────────────
const waveBuffers   = new Map(); // tileId → Float32Array committed peak history
const waveHeads     = new Map(); // tileId → next write index
const wavePeakAccum = new Map(); // tileId → running peak for the current slot
const waveLiveLvl   = new Map(); // tileId → fast EMA for the live right-edge preview
const WAVE_BUF_SIZE   = 512;
const WAVE_FAST_MS    = 50;
const WAVE_SLOT_MS    = 400;
const WAVE_SLOT_TICKS = WAVE_SLOT_MS / WAVE_FAST_MS;
const WAVE_DISPLAY_N  = 300;
let waveTimerId    = null;
let waveRafId      = null;
let waveTickCount  = 0;
let waveLastSlot   = 0;

function startWaveAnimation() {
  if (waveTimerId) return;
  waveTickCount = 0;
  waveLastSlot  = performance.now();
  waveTimerId   = setInterval(waveTickSample, WAVE_FAST_MS);
  waveRafId     = requestAnimationFrame(waveDrawFrame);
}
function stopWaveAnimation() {
  clearInterval(waveTimerId);
  waveTimerId = null;
  if (waveRafId) { cancelAnimationFrame(waveRafId); waveRafId = null; }
}
function waveTickSample() {
  if (typeof room === 'undefined' || !room) return;
  const levels = new Map();
  const lp = room.localParticipant;
  if (lp) {
    const localLvl = typeof getLocalMicLevel === 'function' ? getLocalMicLevel() : null;
    levels.set(`tile-${lp.identity}`, (localLvl != null ? localLvl : lp.audioLevel) || 0);
  }
  room.remoteParticipants?.forEach(p => levels.set(`tile-${p.identity}`, p.audioLevel || 0));

  for (const [tileId] of waveBuffers) {
    const raw = levels.get(tileId) || 0;
    wavePeakAccum.set(tileId, Math.max(wavePeakAccum.get(tileId) || 0, raw));
    const prev = waveLiveLvl.get(tileId) || 0;
    waveLiveLvl.set(tileId, raw > prev ? raw : raw * 0.3 + prev * 0.7);
  }

  waveTickCount++;
  if (waveTickCount < WAVE_SLOT_TICKS) return;
  waveTickCount = 0;

  for (const [tileId, buf] of waveBuffers) {
    buf[waveHeads.get(tileId) % WAVE_BUF_SIZE] = wavePeakAccum.get(tileId) || 0;
    waveHeads.set(tileId, (waveHeads.get(tileId) || 0) + 1);
    wavePeakAccum.set(tileId, 0);
  }
  waveLastSlot = performance.now();
}
const WAVE_MAX_FPS = 20;
const WAVE_FRAME_MS = 1000 / WAVE_MAX_FPS;
let _waveLastFrameTs = 0;

function waveDrawFrame(ts) {
  if (!waveTimerId) return;
  waveRafId = requestAnimationFrame(waveDrawFrame);
  if (ts - _waveLastFrameTs < WAVE_FRAME_MS) return;
  _waveLastFrameTs = ts;
  if (!waveBuffers.size) return;

  const frac = Math.min(1, (performance.now() - waveLastSlot) / WAVE_SLOT_MS);
  for (const [tileId, buf] of waveBuffers) {
    _drawWave(tileId, buf, waveHeads.get(tileId) || 0, frac, waveLiveLvl.get(tileId) || 0);
  }
}
function _drawWave(tileId, buf, head, frac, liveLvl) {
  const tile = document.getElementById(tileId);
  if (!tile) return;
  const canvas = tile.querySelector('.tile-wave');
  if (!canvas) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  const n   = WAVE_DISPLAY_N;
  const pxS = W / n;
  const cy  = H / 2;
  const amp = cy - 2;

  ctx.beginPath();
  ctx.moveTo(0, cy); ctx.lineTo(W, cy);
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = 0.5;
  ctx.stroke();

  const MIN_DB = -30;
  const lvlToDev = lvl => {
    if (lvl < 0.001) return 1;
    const norm = (20 * Math.log10(lvl) - MIN_DB) / -MIN_DB;
    return Math.max(1, Math.min(amp, norm * amp));
  };

  const devs = new Float32Array(n + 2);
  for (let i = 0; i <= n; i++) {
    const si = ((head - 1 - (n - i)) % WAVE_BUF_SIZE + WAVE_BUF_SIZE * 4) % WAVE_BUF_SIZE;
    devs[i] = lvlToDev(buf[si]);
  }
  devs[n + 1] = lvlToDev(liveLvl);

  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
  ctx.translate(-frac * pxS, 0);

  ctx.beginPath();
  ctx.moveTo(0, cy - devs[0]);
  for (let i = 0; i <= n; i++) {
    const mx = (i + 0.5) * pxS;
    const my = (cy - devs[i] + cy - devs[i + 1]) / 2;
    ctx.quadraticCurveTo(i * pxS, cy - devs[i], mx, my);
  }
  ctx.lineTo((n + 1) * pxS, cy - devs[n + 1]);
  ctx.lineTo((n + 1) * pxS, cy + devs[n + 1]);
  for (let i = n + 1; i >= 1; i--) {
    const mx = (i - 0.5) * pxS;
    const my = (cy + devs[i] + cy + devs[i - 1]) / 2;
    ctx.quadraticCurveTo(i * pxS, cy + devs[i], mx, my);
  }
  ctx.lineTo(0, cy + devs[0]);
  ctx.closePath();

  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.fill();
  ctx.restore();
}

function toggleVideoHide(fullTileId) {
  if (hiddenVideoTiles.has(fullTileId)) {
    hiddenVideoTiles.delete(fullTileId);
  } else {
    hiddenVideoTiles.add(fullTileId);
  }
  const tile = document.getElementById(fullTileId);
  if (!tile) return;
  const hidden = hiddenVideoTiles.has(fullTileId);
  tile.style.display = hidden ? 'none' : '';
  layoutTiles();
  updateHiddenChip();
}

function updateHiddenChip() {
  let chip = document.getElementById('hidden-tiles-chip');
  const count = hiddenVideoTiles.size;
  if (count === 0) {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    chip = document.createElement('button');
    chip.id = 'hidden-tiles-chip';
    chip.className = 'hidden-tiles-chip';
    chip.addEventListener('click', () => {
      for (const id of [...hiddenVideoTiles]) toggleVideoHide(id);
    });
    const stageEl = document.getElementById('stage');
    if (stageEl) stageEl.appendChild(chip);
  }
  chip.textContent = count === 1 ? '1 hidden — Show' : `${count} hidden — Show all`;
}


// ── Rendering ────────────────────────────────────────────────────────────────

function renderLocalParticipant() {
  emptyMsg?.remove();
  const lp = room.localParticipant;
  const tile = createTile(lp.identity, true, `${labelFor(lp)} (you)`);

  lp.videoTrackPublications.forEach(pub => {
    if (pub.track && pub.source === Track.Source.Camera) {
      attachVideoToTile(tile, pub.track);
    }
  });
  updateCameraCover(tile, lp);

  stage.appendChild(tile);
  layoutTiles();
}

function renderRemoteParticipant(participant) {
  if (document.getElementById(`tile-${participant.identity}`)) return;
  const tile = createTile(participant.identity, false, labelFor(participant));

  participant.videoTrackPublications.forEach(pub => {
    if (pub.track && pub.isSubscribed && pub.source === Track.Source.Camera) {
      attachVideoToTile(tile, pub.track);
    }
  });
  participant.audioTrackPublications.forEach(pub => {
    if (pub.track && pub.isSubscribed) {
      const audioEl = pub.track.attach();
      if (audioEl && activeSpkDeviceId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(activeSpkDeviceId).catch(() => {});
      }
      const sid = pub.track.sid || pub.trackSid;
      if (sid) remoteAudioTrackSids.set(participant.identity, sid);
    }
  });

  updateCameraCover(tile, participant);

  stage.appendChild(tile);
  layoutTiles();
  if (raisedHands.has(participant.identity)) {
    updateHandIndicator(participant.identity, true);
  }
}

function createTile(tileId, isLocal, labelText) {
  const tile = document.createElement('div');
  tile.className = 'participant-tile' + (isLocal ? ' local' : '');
  tile.id = `tile-${tileId}`;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  if (isLocal) video.muted = true;

  const label = document.createElement('div');
  label.className = 'tile-label';

  const qualDot = document.createElement('span');
  qualDot.className = 'quality-dot unknown';

  label.appendChild(qualDot);
  label.appendChild(document.createTextNode(labelText));
  if (!tileId.endsWith('-screen')) {
    const latencyEl = document.createElement('span');
    latencyEl.className = 'latency-ms';
    label.appendChild(latencyEl);
  }

  const muteIcon = document.createElement('div');
  muteIcon.className = 'tile-muted';
  muteIcon.style.display = 'none';
  muteIcon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <line x1="1" y1="1" x2="23" y2="23"/>
    <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/>
    <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/>
    <line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>
  </svg>`;

  tile.appendChild(video);
  tile.appendChild(label);
  tile.appendChild(muteIcon);

  // Hand indicator — only on camera tiles, not screen-share tiles
  if (!tileId.endsWith('-screen')) {
    const handEl = document.createElement('div');
    handEl.className = 'tile-hand';
    handEl.style.display = 'none';
    handEl.textContent = '✋';
    if (IS_HOST) {
      handEl.title = 'Click to lower hand';
      handEl.addEventListener('click', e => {
        e.stopPropagation();
        clearHand(tileId.replace(/^tile-/, ''));
      });
    }
    tile.appendChild(handEl);
  }

  // Scrolling waveform strip — camera tiles only, full-width at bottom of tile
  if (!tileId.endsWith('-screen')) {
    const waveCanvas = document.createElement('canvas');
    waveCanvas.className = 'tile-wave';
    tile.appendChild(waveCanvas);
    waveBuffers.set(tile.id, new Float32Array(WAVE_BUF_SIZE));
    waveHeads.set(tile.id, 0);
    wavePeakAccum.set(tile.id, 0);
    waveLiveLvl.set(tile.id, 0);
    startWaveAnimation();
  }

  // Video cover — shown when video is hidden; stays invisible until toggled
  if (!tileId.endsWith('-screen')) {
    const cover = document.createElement('div');
    cover.className = 'tile-video-cover';
    const avatar = document.createElement('div');
    avatar.className = 'tile-cover-avatar';
    avatar.textContent = labelText.replace(/\s*\(you\)\s*$/, '').trim().charAt(0) || '?';
    const nameEl = document.createElement('div');
    nameEl.className = 'tile-cover-name';
    nameEl.textContent = labelText.replace(/\s*\(you\)\s*$/, '').trim();
    cover.appendChild(avatar);
    cover.appendChild(nameEl);
    tile.appendChild(cover);

    // Hide / show video button
    const hideBtn = document.createElement('button');
    hideBtn.className = 'tile-hide-video';
    hideBtn.title = 'Hide video';
    hideBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
      <circle cx="12" cy="12" r="3"/>
    </svg>`;
    hideBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleVideoHide(tile.id);
    });
    tile.appendChild(hideBtn);
  }

  // Pin / unpin this tile to the stage (per-user, local only)
  const pinBtn = document.createElement('button');
  pinBtn.className = 'tile-pin';
  pinBtn.title = 'Pin to stage';
  pinBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <line x1="12" y1="17" x2="12" y2="22"/>
    <path d="M9 10.8V7a3 3 0 0 1 6 0v3.8a2 2 0 0 0 .59 1.42L17 13.5V15H7v-1.5l1.41-1.28A2 2 0 0 0 9 10.8z"/>
  </svg>`;
  pinBtn.addEventListener('click', e => {
    e.stopPropagation();
    togglePin(tile.id);
  });
  tile.appendChild(pinBtn);

  // Moderation overlay (host only, non-self, non-screen tiles)
  if (IS_HOST && !isLocal && !tileId.endsWith('-screen')) {
    const modOverlay = document.createElement('div');
    modOverlay.className = 'mod-overlay';

    const muteBtn = document.createElement('button');
    muteBtn.className = 'mod-btn mod-btn-mute';
    muteBtn.title = 'Mute mic';
    muteBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`;
    muteBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const participantIdentity = tileId;
      const trackSid = remoteAudioTrackSids.get(participantIdentity);
      if (!trackSid) { showToast('Audio track not found — participant may not have a mic active'); return; }
      const newMuted = !muteBtn.classList.contains('active');
      // Optimistic update so rapid clicks don't double-fire the same state
      muteBtn.classList.toggle('active', newMuted);
      muteBtn.title = newMuted ? 'Unmute mic' : 'Mute mic';
      if (!newMuted) {
        // Unmuting: ask the participant to unmute themselves via data channel.
        // LiveKit's server-side unmute requires enable_remote_unmute config;
        // the data-channel approach works regardless.
        await broadcastData({ type: 'force_unmute', identity: participantIdentity });
        showToast(`${labelText} unmuted`);
      } else {
        try {
          const res = await fetch(`/api/session/${SESSION_ID}/mute/${encodeURIComponent(participantIdentity)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host_token: HOST_TOKEN, track_sid: trackSid, muted: true }),
          });
          if (res.ok) showToast(`${labelText} muted`);
          else {
            muteBtn.classList.remove('active');
            muteBtn.title = 'Mute mic';
            showToast('Mute failed');
          }
        } catch (err) {
          muteBtn.classList.remove('active');
          muteBtn.title = 'Mute mic';
          showToast('Mute failed');
        }
      }
    });

    const kickBtn = document.createElement('button');
    kickBtn.className = 'mod-btn mod-btn-kick';
    kickBtn.title = 'Kick participant';
    kickBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    kickBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const participantIdentity = tileId;
      if (!confirm(`Remove ${labelText} from the session?`)) return;
      try {
        const res = await fetch(`/api/session/${SESSION_ID}/kick/${encodeURIComponent(participantIdentity)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host_token: HOST_TOKEN }),
        });
        if (res.ok) showToast(`${labelText} removed`);
        else showToast('Kick failed');
      } catch (err) { showToast('Kick failed'); }
    });

    modOverlay.appendChild(muteBtn);
    modOverlay.appendChild(kickBtn);
    tile.appendChild(modOverlay);
  }

  // Drag to reorder (grid mode only; disabled on any interactive child)
  tile.draggable = true;
  tile.addEventListener('dragstart', e => {
    if (e.target.closest('button, .mod-overlay')) { e.preventDefault(); return; }
    _dragSrcTileId = tile.id;
    tile.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tile.id);
  });
  tile.addEventListener('dragend', () => {
    tile.classList.remove('dragging');
    document.querySelectorAll('.participant-tile.drag-over')
      .forEach(t => t.classList.remove('drag-over'));
    _dragSrcTileId = null;
  });
  tile.addEventListener('dragover', e => {
    if (!_dragSrcTileId || _dragSrcTileId === tile.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!tile.classList.contains('drag-over')) {
      document.querySelectorAll('.participant-tile.drag-over')
        .forEach(t => t.classList.remove('drag-over'));
      tile.classList.add('drag-over');
    }
  });
  tile.addEventListener('dragleave', e => {
    if (!tile.contains(e.relatedTarget)) tile.classList.remove('drag-over');
  });
  tile.addEventListener('drop', e => {
    e.preventDefault();
    tile.classList.remove('drag-over');
    if (!_dragSrcTileId || _dragSrcTileId === tile.id) return;
    const srcIdx = tileOrder.indexOf(_dragSrcTileId);
    const dstIdx = tileOrder.indexOf(tile.id);
    if (srcIdx < 0 || dstIdx < 0) return;
    tileOrder.splice(srcIdx, 1);
    tileOrder.splice(dstIdx, 0, _dragSrcTileId);
    layoutTiles();
  });

  tileOrder.push(tile.id);
  return tile;
}

function removeTile(id) {
  waveBuffers.delete(id);
  waveHeads.delete(id);
  wavePeakAccum.delete(id);
  waveLiveLvl.delete(id);
  hiddenVideoTiles.delete(id);
  updateHiddenChip();
  if (waveBuffers.size === 0) stopWaveAnimation();
  document.getElementById(id)?.remove();
  const idx = tileOrder.indexOf(id);
  if (idx !== -1) tileOrder.splice(idx, 1);
  pinnedIds.delete(id);
  if (activeSpeakerTileId === id) activeSpeakerTileId = null;
}

function attachVideoToTile(tile, track) {
  const video = tile.querySelector('video');
  track.attach(video);
}

function updateMuteIndicator(tile, participant) {
  const muteEl = tile.querySelector('.tile-muted');
  if (!muteEl) return;
  let micPubs = [...participant.audioTrackPublications.values()]
    .filter(pub => pub.source === Track.Source.Microphone);
  const muted = micPubs.length === 0 || micPubs.every(pub => pub.isMuted);
  muteEl.style.display = muted ? 'flex' : 'none';
  // Keep the host's force-mute button in sync with the actual track state
  const modMuteBtn = tile.querySelector('.mod-btn-mute');
  if (modMuteBtn) {
    modMuteBtn.classList.toggle('active', muted);
    modMuteBtn.title = muted ? 'Unmute mic' : 'Mute mic';
  }
}

function updateCameraCover(tile, participant) {
  const camPubs = [...participant.videoTrackPublications.values()]
    .filter(pub => pub.source === Track.Source.Camera);
  const cameraOff = camPubs.length === 0 || camPubs.every(pub => pub.isMuted);
  tile.classList.toggle('camera-off', cameraOff);
}

function updateQualityIndicator(tile, quality) {
  const dot = tile.querySelector('.quality-dot');
  if (!dot) return;
  dot.className = 'quality-dot';
  if (quality === ConnectionQuality.Excellent || quality === ConnectionQuality.Good) {
    dot.classList.add('good');
  } else if (quality === ConnectionQuality.Poor) {
    dot.classList.add('fair');
  } else if (quality === ConnectionQuality.Lost) {
    dot.classList.add('poor');
  } else {
    dot.classList.add('unknown');
  }
}

// ── Layout engine ────────────────────────────────────────────────────────────
//
// Tiles live in two regions: #stage (large) and #filmstrip (thumbnails).
// layoutTiles() decides which tiles go where based on the current view mode,
// pins, screen shares and the active speaker, then reparents them. Moving a
// tile element keeps its attached <video> stream playing — no re-subscribe.

function focusTileIds() {
  const ids = tileOrder.filter(id => document.getElementById(id) && !hiddenVideoTiles.has(id));

  // Grid mode with nothing pinned: every tile is equal — all on the stage.
  if (viewMode === 'grid' && pinnedIds.size === 0) {
    return new Set(ids);
  }

  const focus = new Set();
  // Pinned tiles are always featured.
  for (const id of ids) if (pinnedIds.has(id)) focus.add(id);
  // Screen shares are almost always what you want to watch — auto-feature them.
  for (const id of ids) if (id.endsWith('-screen')) focus.add(id);
  // Spotlight mode features the active speaker when nothing is pinned.
  if (viewMode === 'spotlight' && activeSpeakerTileId && ids.includes(activeSpeakerTileId)) {
    focus.add(activeSpeakerTileId);
  }
  // Always keep at least one tile on the stage.
  if (focus.size === 0) {
    if (viewMode === 'spotlight' && ids.length) focus.add(ids[0]);
    else return new Set(ids);
  }
  return focus;
}

function applyRegion(container, desiredIds) {
  // Skip if the region already holds exactly these tiles in this order —
  // avoids needless reparenting (which can briefly flicker video).
  const current = [...container.children]
    .filter(c => c.classList.contains('participant-tile'))
    .map(c => c.id);
  if (current.length === desiredIds.length && current.every((id, i) => id === desiredIds[i])) {
    return;
  }
  for (const id of desiredIds) {
    const el = document.getElementById(id);
    if (el) container.appendChild(el);
  }
}

function layoutTiles() {
  if (!stage || !filmstrip) return;
  const ids = tileOrder.filter(id => document.getElementById(id) && !hiddenVideoTiles.has(id));
  const focus = focusTileIds();
  const onStage = ids.filter(id => focus.has(id));
  const thumbs  = ids.filter(id => !focus.has(id));

  applyRegion(stage, onStage);
  applyRegion(filmstrip, thumbs);

  stage.className = 'stage s' + Math.min(Math.max(onStage.length, 1), 6);
  filmstrip.classList.toggle('hidden', thumbs.length === 0);
  grid.className = 'video-grid ' + (thumbs.length ? 'view-stage' : 'view-grid');

  updatePinIndicators();
}

function updatePinIndicators() {
  for (const id of tileOrder) {
    const el = document.getElementById(id);
    if (!el) continue;
    const pinned = pinnedIds.has(id);
    el.classList.toggle('pinned', pinned);
    el.querySelector('.tile-pin')?.classList.toggle('active', pinned);
  }
}

function togglePin(tileId) {
  if (pinnedIds.has(tileId)) pinnedIds.delete(tileId);
  else pinnedIds.add(tileId);
  layoutTiles();
}

function setViewMode(mode) {
  viewMode = mode;
  try { localStorage.setItem(VIEW_KEY, mode); } catch (e) {}
  btnView?.classList.toggle('active', mode === 'spotlight');
  layoutTiles();
}

// ── Controls ─────────────────────────────────────────────────────────────────

function closeAllDeviceDropdowns() {
  document.getElementById('mic-dropdown')?.classList.remove('open');
  document.getElementById('cam-dropdown')?.classList.remove('open');
  document.getElementById('btn-mic-caret')?.classList.remove('open');
  document.getElementById('btn-cam-caret')?.classList.remove('open');
}

async function openDeviceDropdown(kind) {
  const dropdownId = kind === 'audioinput' ? 'mic-dropdown' : 'cam-dropdown';
  const caretId    = kind === 'audioinput' ? 'btn-mic-caret' : 'btn-cam-caret';
  const dropdown   = document.getElementById(dropdownId);
  if (!dropdown) return;

  dropdown.innerHTML = '';
  const label = document.createElement('div');
  label.className = 'device-dropdown-label';
  label.textContent = kind === 'audioinput' ? 'Microphone' : 'Camera';
  dropdown.appendChild(label);

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const activeId = kind === 'audioinput' ? activeMicDeviceId : activeCamDeviceId;
    let idx = 0;
    devices.filter(d => d.kind === kind).forEach(d => {
      const btn = document.createElement('button');
      btn.className = 'device-dropdown-item' + (d.deviceId === activeId ? ' active' : '');
      const check = document.createElement('span');
      check.className = 'check';
      check.textContent = d.deviceId === activeId ? '✓' : '';
      btn.appendChild(check);
      const name = document.createTextNode(d.label || `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${++idx}`);
      btn.appendChild(name);
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        closeAllDeviceDropdowns();
        if (isSwitchingDevice) return;
        isSwitchingDevice = true;
        try {
          if (kind === 'audioinput') {
            try {
              await room.switchActiveDevice('audioinput', d.deviceId);
            } catch (err) {
              showToast('Could not switch microphone');
              return;
            }
            activeMicDeviceId = d.deviceId;
            try { localStorage.setItem(DEVICE_KEY_MIC, d.deviceId); } catch (_e) {}
            await applyMonoDownmix();
            if (isRecording) {
              if (pcmNode) await restartPcmCapture();
              else if (audioRecorder) restartOpusCapture();
            }
          } else {
            try {
              await room.switchActiveDevice('videoinput', d.deviceId);
            } catch (err) {
              showToast('Could not switch camera');
              return;
            }
            activeCamDeviceId = d.deviceId;
            try { localStorage.setItem(DEVICE_KEY_CAM, d.deviceId); } catch (_e) {}
          }
        } finally {
          isSwitchingDevice = false;
        }
      });
      dropdown.appendChild(btn);
    });
  } catch (e) {
    console.warn('Could not enumerate devices:', e);
  }

  // Append mirror-toggle to camera dropdown
  if (kind === 'videoinput') {
    const divider = document.createElement('div');
    divider.className = 'device-dropdown-divider';
    dropdown.appendChild(divider);
    const btn = document.createElement('button');
    btn.className = 'device-dropdown-item' + (mirrorOff ? '' : ' active');
    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = mirrorOff ? '' : '✓';
    btn.appendChild(check);
    btn.appendChild(document.createTextNode('Mirror my video (only for me)'));
    btn.addEventListener('click', e => {
      e.stopPropagation();
      toggleMirror();
      closeAllDeviceDropdowns();
    });
    dropdown.appendChild(btn);
  }

  // Append speaker section to mic dropdown if supported
  if (kind === 'audioinput' && typeof HTMLMediaElement.prototype.setSinkId === 'function') {
    try {
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const outputDevices = allDevices.filter(d => d.kind === 'audiooutput');
      if (outputDevices.length > 0) {
        const divider = document.createElement('div');
        divider.className = 'device-dropdown-divider';
        dropdown.appendChild(divider);
        const spkLabel = document.createElement('div');
        spkLabel.className = 'device-dropdown-label';
        spkLabel.textContent = 'Speaker / Headphones';
        dropdown.appendChild(spkLabel);
        let idx = 0;
        outputDevices.forEach(d => {
          const btn = document.createElement('button');
          btn.className = 'device-dropdown-item' + (d.deviceId === activeSpkDeviceId ? ' active' : '');
          const check = document.createElement('span');
          check.className = 'check';
          check.textContent = d.deviceId === activeSpkDeviceId ? '✓' : '';
          btn.appendChild(check);
          btn.appendChild(document.createTextNode(d.label || `Speaker ${++idx}`));
          btn.addEventListener('click', e => {
            e.stopPropagation();
            closeAllDeviceDropdowns();
            updateSpeakerOutput(d.deviceId);
          });
          dropdown.appendChild(btn);
        });
      }
    } catch (e) {}
  }

  dropdown.classList.add('open');
  document.getElementById(caretId)?.classList.add('open');
}

function toggleMirror() {
  mirrorOff = !mirrorOff;
  document.body.classList.toggle('no-mirror', mirrorOff);
  try { localStorage.setItem(MIRROR_KEY, String(!mirrorOff)); } catch (e) {}
}

function updateSpeakerOutput(deviceId) {
  activeSpkDeviceId = deviceId;
  try { localStorage.setItem(DEVICE_KEY_SPK, deviceId); } catch (_e) {}
  document.querySelectorAll('audio').forEach(el => {
    if (typeof el.setSinkId === 'function') {
      el.setSinkId(deviceId).catch(() => {});
    }
  });
}

function setupDeviceButtons(micDeviceId, camDeviceId) {
  activeMicDeviceId = micDeviceId;
  activeCamDeviceId = camDeviceId;

  document.getElementById('btn-mic-caret')?.addEventListener('click', async e => {
    e.stopPropagation();
    const isOpen = document.getElementById('mic-dropdown')?.classList.contains('open');
    closeAllDeviceDropdowns();
    if (!isOpen) await openDeviceDropdown('audioinput');
  });
  document.getElementById('btn-cam-caret')?.addEventListener('click', async e => {
    e.stopPropagation();
    const isOpen = document.getElementById('cam-dropdown')?.classList.contains('open');
    closeAllDeviceDropdowns();
    if (!isOpen) await openDeviceDropdown('videoinput');
  });

  if (typeof HTMLMediaElement.prototype.setSinkId === 'function' && activeSpkDeviceId) {
    updateSpeakerOutput(activeSpkDeviceId);
  }
}

function setupControls() {
  document.addEventListener('click', closeAllDeviceDropdowns);

  btnRaiseHand?.addEventListener('click', toggleHand);

  // Restore the user's saved layout preference, then wire the toggle.
  try {
    const saved = localStorage.getItem(VIEW_KEY);
    if (saved === 'grid' || saved === 'spotlight') viewMode = saved;
  } catch (e) {}

  btnView?.classList.toggle('active', viewMode === 'spotlight');
  btnView?.addEventListener('click', () => {
    setViewMode(viewMode === 'grid' ? 'spotlight' : 'grid');
    showToast(`Layout: ${viewMode === 'spotlight' ? 'Active speaker' : 'Grid'}`);
  });

  // Fullscreen toggle with auto-hide header/controls on mouse idle
  let fsHideTimer = null;
  const FS_ICON_EXPAND   = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
  const FS_ICON_COMPRESS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 0 2-2h3M3 16h3a2 2 0 0 0 2 2v3"/></svg>`;

  function applyFullscreenState(isFS) {
    document.body.classList.toggle('is-fullscreen', isFS);
    btnFullscreen?.classList.toggle('active', isFS);
    if (btnFullscreen) {
      btnFullscreen.innerHTML = isFS ? FS_ICON_COMPRESS : FS_ICON_EXPAND;
      btnFullscreen.title = isFS ? 'Exit fullscreen' : 'Fullscreen';
    }
    if (!isFS) {
      document.body.classList.remove('controls-peek');
      clearTimeout(fsHideTimer);
    }
  }

  btnFullscreen?.addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  });

  document.addEventListener('fullscreenchange', () => {
    applyFullscreenState(!!document.fullscreenElement);
  });

  // True while the user is typing in a text field (chat, share link, etc.) —
  // the controls must stay visible so they can see what they're typing.
  function isTypingInField() {
    const el = document.activeElement;
    if (!el) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color']
      .includes((el.type || 'text').toLowerCase());
  }

  function peekControls() {
    if (!document.body.classList.contains('is-fullscreen')) return;
    document.body.classList.add('controls-peek');
    clearTimeout(fsHideTimer);
    fsHideTimer = setTimeout(() => {
      // Re-arm instead of hiding while a text field still has focus.
      if (isTypingInField()) { peekControls(); return; }
      document.body.classList.remove('controls-peek');
    }, 3000);
  }

  document.addEventListener('mousemove', peekControls);
  document.addEventListener('keydown', e => {
    if (isTypingInField()) peekControls();
  });

  btnChat?.addEventListener('click', () => {
    const open = chatPanel?.classList.toggle('open');
    btnChat.classList.toggle('active', open);
    document.querySelector('.studio-layout')?.classList.toggle('chat-open', open);
    document.body.classList.toggle('chat-open', open);
    if (open) {
      chatInput?.focus();
      btnChat.classList.remove('chat-unread');
    }
  });
  btnChatSend?.addEventListener('click', sendChat);
  chatInput?.addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });

  btnFiles?.addEventListener('click', e => {
    e.stopPropagation();
    const open = filesPanel.style.display !== 'none';
    closeAllPanels();
    if (!open) { filesPanel.style.display = 'flex'; fetchFiles(); }
  });
  filesPanel?.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', () => {
    if (filesPanel && filesPanel.style.display !== 'none') {
      filesPanel.style.display = 'none';
    }
  });

  const btnWaitroom   = document.getElementById('btn-waitroom');
  const waitroomPanel = document.getElementById('waitroom-panel');
  btnWaitroom?.addEventListener('click', e => {
    e.stopPropagation();
    const open = waitroomPanel?.style.display !== 'none';
    closeAllPanels();
    if (!open && waitroomPanel) waitroomPanel.style.display = 'flex';
  });
  waitroomPanel?.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', () => {
    if (waitroomPanel && waitroomPanel.style.display !== 'none') {
      waitroomPanel.style.display = 'none';
    }
  });

  recIndicator?.addEventListener('click', e => {
    e.stopPropagation();
    recIndicator.classList.toggle('popover-open');
  });
  document.addEventListener('click', e => {
    if (recIndicator && !recIndicator.contains(e.target)) {
      recIndicator.classList.remove('popover-open');
    }
  });

  let statsHideTimer = null;
  function showStatsPanel() {
    clearTimeout(statsHideTimer);
    if (statsPanel) statsPanel.style.display = 'flex';
    latencyWrap?.classList.add('active');
    if (!statsInterval) {
      updateStatsPanel();
      statsInterval = setInterval(updateStatsPanel, 2000);
    }
  }
  function hideStatsPanel() {
    statsHideTimer = setTimeout(() => {
      if (statsPanel) statsPanel.style.display = 'none';
      latencyWrap?.classList.remove('active');
      clearInterval(statsInterval);
      statsInterval = null;
    }, 150);
  }
  latencyWrap?.addEventListener('mouseenter', showStatsPanel);
  latencyWrap?.addEventListener('mouseleave', hideStatsPanel);
  statsPanel?.addEventListener('mouseenter', () => clearTimeout(statsHideTimer));
  statsPanel?.addEventListener('mouseleave', hideStatsPanel);

  btnMic?.addEventListener('click', async () => {
    const enabled = room.localParticipant.isMicrophoneEnabled;
    await room.localParticipant.setMicrophoneEnabled(!enabled);
    micMuted = enabled; // enabled=true → we just muted; false → we just unmuted
    btnMic.classList.toggle('muted', enabled);
    btnMic.closest('.device-btn-group')?.classList.toggle('muted', enabled);
  });

  btnCam?.addEventListener('click', async () => {
    const enabled = room.localParticipant.isCameraEnabled;
    await room.localParticipant.setCameraEnabled(!enabled);
    btnCam.classList.toggle('muted', enabled);
    btnCam.closest('.device-btn-group')?.classList.toggle('muted', enabled);
    const tile = document.getElementById(`tile-${room.localParticipant.identity}`);
    if (tile) updateCameraCover(tile, room.localParticipant);
  });

  try { mirrorOff = localStorage.getItem(MIRROR_KEY) === 'false'; } catch (e) {}
  document.body.classList.toggle('no-mirror', mirrorOff);

  btnScreen?.addEventListener('click', async () => {
    const isSharing = room.localParticipant.isScreenShareEnabled;
    try {
      await room.localParticipant.setScreenShareEnabled(!isSharing);
      btnScreen.classList.toggle('active', !isSharing);

      if (!isSharing) {
        // Render our own screen share tile
        room.localParticipant.videoTrackPublications.forEach(pub => {
          if (pub.source === Track.Source.ScreenShare && pub.track) {
            const tile = createTile(identity + '-screen', false, `${displayName} (screen)`);
            stage.appendChild(tile);
            attachVideoToTile(tile, pub.track);
            layoutTiles();
          }
        });
        // Start recording the screen if recording is already in progress
        if (isRecording && !screenRecorder) {
          startScreenRecording();
        }
      } else {
        cleanupLocalScreen();
      }
    } catch (e) {
      // User cancelled the picker or permission denied
    }
  });

  btnLeave?.addEventListener('click', leaveSession);
  btnAlertDismiss?.addEventListener('click', () => alertBanner?.classList.add('hidden'));

  btnAlert?.addEventListener('click', e => {
    e.stopPropagation();
    const open = alertPanel?.style.display !== 'none';
    closeAllPanels();
    if (!open) { if (alertPanel) alertPanel.style.display = 'flex'; btnAlert?.classList.add('active'); }
  });
  btnAlertSend?.addEventListener('click', () => {
    const text = alertCustom?.value.trim();
    if (text) { sendAlert(text); alertCustom.value = ''; }
  });
  alertCustom?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const text = alertCustom.value.trim();
      if (text) { sendAlert(text); alertCustom.value = ''; }
    }
  });
  document.addEventListener('click', e => {
    if (alertPanel && alertPanel.style.display !== 'none' && !alertPanel.contains(e.target) && e.target !== btnAlert) {
      alertPanel.style.display = 'none';
      btnAlert?.classList.remove('active');
    }
  });

  const topicPopover = document.getElementById('topic-popover');
  const btnTopicStamp = document.getElementById('btn-topic-stamp');
  document.getElementById('btn-sync-beep')?.addEventListener('click', () => sendSyncBeep());

  btnNewTopic?.addEventListener('click', e => {
    e.stopPropagation();
    const open = topicPopover?.classList.contains('open');
    topicPopover?.classList.toggle('open', !open);
    btnNewTopic.classList.toggle('active', !open);
    if (!open) topicInput?.focus();
  });
  btnTopicStamp?.addEventListener('click', () => createMarker());
  topicInput?.addEventListener('keydown', e => { if (e.key === 'Enter') createMarker(); });
  document.addEventListener('click', e => {
    if (topicPopover?.classList.contains('open') &&
        !topicPopover.contains(e.target) && e.target !== btnNewTopic) {
      topicPopover.classList.remove('open');
      btnNewTopic?.classList.remove('active');
    }
  });

  if (IS_HOST) {
    btnRecord?.addEventListener('click', startRecording);
    btnStopRec?.addEventListener('click', stopRecordingWithBeep);
    btnEnd?.addEventListener('click', endSession);
    setupUploadsPanel();
    btnShowShare?.addEventListener('click', e => {
      e.stopPropagation();
      const menu = document.getElementById('share-menu');
      if (menu) menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
    });
    btnCopy?.addEventListener('click', () => {
      navigator.clipboard.writeText(JOIN_LINK);
      showToast('Join link copied!');
    });
    btnCopyObs?.addEventListener('click', () => {
      const obsLinkEl = document.getElementById('obs-link');
      if (obsLinkEl) navigator.clipboard.writeText(obsLinkEl.value);
      showToast('OBS link copied!');
    });
    document.addEventListener('click', e => {
      const wrap = document.getElementById('share-menu-wrap');
      const menu = document.getElementById('share-menu');
      if (menu && wrap && !wrap.contains(e.target)) menu.style.display = 'none';
    });
  }

  setupTimerBar();
  if (IS_HOST) setupTimerControls();
  setupKeyboardShortcuts();
  setupEscapeToClose();
  setupToolbarTooltips();
}

function setupKeyboardShortcuts() {
  document.addEventListener('keydown', e => {
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (document.activeElement?.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    switch (e.key) {
      case ' ':
        e.preventDefault();
        btnMic?.click();
        break;
      case 'm':
      case 'M':
        if (isRecording) { e.preventDefault(); btnNewTopic?.click(); }
        break;
      case 'r':
      case 'R':
        if (IS_HOST) {
          e.preventDefault();
          if (isRecording) btnStopRec?.click();
          else btnRecord?.click();
        }
        break;
      case 'a':
      case 'A':
        e.preventDefault();
        document.getElementById('btn-alert')?.click();
        break;
      case 'c':
      case 'C':
        e.preventDefault();
        document.getElementById('btn-chat')?.click();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        document.getElementById('btn-fullscreen')?.click();
        break;
      case 'h':
      case 'H':
        e.preventDefault();
        document.getElementById('btn-raise-hand')?.click();
        break;
      case 'o':
      case 'O':
        if (IS_HOST) { e.preventDefault(); toggleTimerPopout(); }
        break;
      case 't':
      case 'T':
        if (IS_HOST) { e.preventDefault(); document.getElementById('btn-timer')?.click(); }
        break;
      case 'p':
      case 'P':
        if (IS_HOST) { e.preventDefault(); btnTimerSS?.click(); }
        break;
      case 'n':
      case 'N':
        if (IS_HOST) { e.preventDefault(); btnTimerSkip?.click(); }
        break;
      case '=':
      case '+':
        if (IS_HOST) { e.preventDefault(); btnTimerP30?.click(); }
        break;
      case '0':
        if (IS_HOST) { e.preventDefault(); btnTimerStop?.click(); }
        break;
    }
  });
}

// ── Panel helpers ─────────────────────────────────────────────────────────────

function closeAllPanels() {
  let closed = false;
  const shareMenuEl = document.getElementById('share-menu');
  if (shareMenuEl && shareMenuEl.style.display !== 'none') { shareMenuEl.style.display = 'none'; closed = true; }
  if (timerPanel && timerPanel.style.display !== 'none') {
    timerPanel.style.display = 'none';
    btnTimerBtn?.classList.remove('active');
    closed = true;
  }
  if (alertPanel && alertPanel.style.display !== 'none') {
    alertPanel.style.display = 'none';
    btnAlert?.classList.remove('active');
    closed = true;
  }
  if (filesPanel && filesPanel.style.display !== 'none') {
    filesPanel.style.display = 'none';
    closed = true;
  }
  const wp = document.getElementById('waitroom-panel');
  if (wp && wp.style.display !== 'none') { wp.style.display = 'none'; closed = true; }
  const up = document.getElementById('uploads-panel');
  if (up && up.style.display !== 'none') { up.style.display = 'none'; closed = true; }
  return closed;
}

// Escape dismisses the topmost transient UI: popovers/dropdowns first, then the
// floating notes panel. Chat is a docked side panel, so it stays put.
function closeTransientUi() {
  let closed = closeAllPanels();
  const topicPop = document.getElementById('topic-popover');
  if (topicPop?.classList.contains('open')) {
    topicPop.classList.remove('open');
    document.getElementById('btn-new-topic')?.classList.remove('active');
    closed = true;
  }
  if (document.querySelector('.device-dropdown.open')) { closeAllDeviceDropdowns(); closed = true; }
  if (recIndicator?.classList.contains('popover-open')) { recIndicator.classList.remove('popover-open'); closed = true; }
  if (!closed) {
    const notes = document.getElementById('notes-panel');
    if (notes?.classList.contains('open')) { toggleNotesPanel(); closed = true; }
  }
  if (closed) {
    const a = document.activeElement;
    if (a && a !== document.body && a.tagName !== 'BUTTON') a.blur();
  }
  return closed;
}

function setupEscapeToClose() {
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (closeTransientUi()) e.preventDefault();
  });
}

// One instant, styled tooltip for the toolbar icons in place of the browser's
// delayed native `title` (which several buttons rewrite as their state changes,
// so read it at hover time). The trailing "[X]" shortcut becomes a keycap.
function setupToolbarTooltips() {
  const tip = document.createElement('div');
  tip.className = 'ctrl-tooltip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  let current = null;

  function hide() {
    tip.classList.remove('show');
    if (current?.dataset.tip) {
      current.title = current.dataset.tip;
      delete current.dataset.tip;
    }
    current = null;
  }
  function show(el) {
    const text = el.title;
    if (!text) return;
    hide();
    current = el;
    el.dataset.tip = text;
    el.removeAttribute('title');
    const m = text.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
    tip.textContent = '';
    tip.append(m ? m[1] : text);
    if (m) { const k = document.createElement('kbd'); k.textContent = m[2]; tip.append(k); }
    tip.classList.add('show');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const left = Math.max(8, Math.min(window.innerWidth - tw - 8, r.left + r.width / 2 - tw / 2));
    tip.style.left = left + 'px';
    tip.style.top = (r.top - tip.offsetHeight - 8) + 'px';
  }

  const SEL = '.controls-bar .ctrl-btn, .controls-bar .device-caret';
  document.addEventListener('mouseover', e => {
    const el = e.target.closest?.(SEL);
    if (el && el !== current) show(el);
    else if (!el && current) hide();
  });
  document.addEventListener('mouseout', e => {
    if (current && !current.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('click', () => { if (current) hide(); }, true);
  document.addEventListener('keydown', hide);
}

// ── Alert ─────────────────────────────────────────────────────────────────────

async function sendAlert(text) {
  if (!text) return;
  await broadcastData({ type: 'alert', text });
  showAlertBanner(text);
  if (alertPanel) alertPanel.style.display = 'none';
  btnAlert?.classList.remove('active');
}

let alertBannerTimer = null;
function showAlertBanner(text) {
  if (!alertBanner || !alertBannerText) return;
  alertBannerText.textContent = text;
  alertBanner.classList.remove('hidden');
  clearTimeout(alertBannerTimer);
  alertBannerTimer = setTimeout(() => alertBanner?.classList.add('hidden'), 8000);
}

// ── Session end ──────────────────────────────────────────────────────────────

async function leaveSession() {
  const busy = uploadPending || isRecording;
  const msg = busy
    ? 'Recordings are still uploading — leaving now may lose data.\n\nLeave anyway?'
    : 'Leave this session?';
  if (!confirm(msg)) return;

  if (isRecording) {
    await stopLocalRecording();
    setRecordingUI(false);
  }

  showUploadBanner('uploading');
  const _leaveEpoch = recordingEpoch;
  await _uploadAllRecordedChunks(_leaveEpoch).catch(() => {});
  _clearEpochMarker(identity, _leaveEpoch);
  // Clear flag so onBeforeUnload doesn't fire a second confirmation on navigation
  uploadPending = false;

  try { await room?.disconnect(); } catch (e) {}
  window.location.href = '/';
}

async function endSession() {
  const busy = uploadPending || isRecording;
  let msg = busy
    ? 'End this session for everyone? Recordings will finish uploading before you are redirected.'
    : 'End this session for everyone?';
  // Warn if a guest is mid-upload (best-effort; the generic prompt is the fallback)
  try {
    const r = await fetch(`/api/session/${SESSION_ID}/wrap-up-status`, { headers: { 'X-Host-Token': HOST_TOKEN } });
    if (r.ok) {
      const st = await r.json();
      const up = st.participants.filter(p => p.state === 'uploading').map(p => p.participant);
      if (up.length) {
        msg = `${up.join(', ')} ${up.length > 1 ? 'are' : 'is'} still uploading. If they close their tab before it finishes they may lose their recording.\n\nEnd the session for everyone anyway?`;
      }
      const unfinished = unfinishedUploadNote(st.participants);
      if (unfinished) msg = `${unfinished}\n\n${msg}`;
    }
  } catch (e) {}
  if (!confirm(msg)) return;

  if (isRecording) {
    await stopLocalRecording();
    setRecordingUI(false);
  }

  // Broadcast and API call are best-effort — don't let either crash the flow
  try { await broadcastData({ type: 'session_ended' }); } catch (e) {}
  try {
    await fetch(`/api/session/${SESSION_ID}/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host_token: HOST_TOKEN }),
    });
  } catch (e) { console.warn('End session API failed:', e); }

  showUploadBanner('uploading');
  const _endEpoch = recordingEpoch;
  await _uploadAllRecordedChunks(_endEpoch).catch(() => {});
  _clearEpochMarker(identity, _endEpoch);
  // Clear flag so onBeforeUnload doesn't fire a second confirmation on navigation
  uploadPending = false;

  try { await room?.disconnect(); } catch (e) {}
  window.location.href = '/dashboard';
}

async function handleSessionEnded() {
  if (isRecording) {
    await stopLocalRecording();
    setRecordingUI(false);
  }
  showUploadBanner('uploading');
  const _unloadGuard = e => { e.preventDefault(); e.returnValue = ''; };
  window.addEventListener('beforeunload', _unloadGuard);
  await new Promise(r => setTimeout(r, 100));
  const _endedEpoch = recordingEpoch;
  await _uploadAllRecordedChunks(_endedEpoch).catch(() => {});
  _clearEpochMarker(identity, _endedEpoch);
  window.removeEventListener('beforeunload', _unloadGuard);

  // Recordings upload automatically above, so a guest normally has nothing
  // left to do. Only if that upload failed, send them to the local upload
  // page to send their recording by hand (a successful upload sent there
  // would just invite a duplicate).
  if (uploadHasError && typeof UPLOAD_TOKEN === 'string' && UPLOAD_TOKEN && typeof SESSION_ID === 'string') {
    const params = new URLSearchParams({ token: UPLOAD_TOKEN });
    if (typeof displayName === 'string' && displayName) params.set('participant', displayName);
    window.location.href = `/local-upload/${SESSION_ID}?${params}`;
  } else {
    window.location.href = '/';
  }
}

// ── Latency measurement ──────────────────────────────────────────────────────

function startLatencyMeasure() {
  if (latencyInterval) return;
  setTimeout(measureAndBroadcastLatency, 1500);
  latencyInterval = setInterval(measureAndBroadcastLatency, 4000);
}

async function measureAndBroadcastLatency() {
  if (!room?.localParticipant) return;
  let rttMs = null;

  // WebRTC candidate-pair stats give true media-path RTT to the SFU
  try {
    const pc = room?.engine?.publisher?.pc;
    if (pc) {
      const stats = await pc.getStats();
      for (const stat of stats.values()) {
        if (stat.type === 'candidate-pair' && stat.nominated && stat.currentRoundTripTime != null) {
          rttMs = Math.round(stat.currentRoundTripTime * 1000);
          break;
        }
      }
    }
  } catch (e) {}

  // Fallback: HTTP round-trip time
  if (rttMs == null) {
    try {
      const t0 = performance.now();
      await fetch(`/api/session/${SESSION_ID}/status`);
      rttMs = Math.round(performance.now() - t0);
    } catch (e) {}
  }

  if (rttMs == null) return;
  localRttMs = rttMs;

  updateLatencyBadge(document.getElementById(`tile-${identity}`), rttMs);

  const val = document.getElementById('latency-value');
  if (latencyWrap && val) {
    val.textContent = `${rttMs}ms`;
    latencyWrap.classList.remove('good', 'fair', 'poor');
    latencyWrap.title = `Your RTT to server: ${rttMs}ms — click for details`;
    if (rttMs < 80)       latencyWrap.classList.add('good');
    else if (rttMs < 150) latencyWrap.classList.add('fair');
    else                  latencyWrap.classList.add('poor');
  }

  // Refresh roundtrip tooltips on all remote tiles
  for (const [remId, theirRtt] of participantLatency) {
    const badge = document.getElementById(`tile-${remId}`)?.querySelector('.latency-ms');
    if (badge) badge.title = `~${rttMs + theirRtt}ms roundtrip`;
  }

  await broadcastData({ type: 'latency_report', identity, rttMs });
}

function updateLatencyBadge(tile, rttMs) {
  if (!tile) return;
  const badge = tile.querySelector('.latency-ms');
  if (!badge) return;
  badge.textContent = `${rttMs}ms`;
  badge.classList.remove('good', 'fair', 'poor');
  if (rttMs < 80)       badge.classList.add('good');
  else if (rttMs < 150) badge.classList.add('fair');
  else                  badge.classList.add('poor');
}

// ── Stats panel ──────────────────────────────────────────────────────────────

async function updateStatsPanel() {
  const content = document.getElementById('stats-content');
  if (!content) return;

  // pcManager is the correct path in LiveKit v2; fall back to top-level for older builds.
  function resolvePc(transport) {
    if (!transport) return null;
    const candidate = transport.pc ?? transport.peerConnection ?? transport._pc;
    return (candidate && typeof candidate.getStats === 'function') ? candidate : null;
  }
  const engine = room?.engine;
  const pubPc = resolvePc(engine?.pcManager?.publisher) ?? resolvePc(engine?.publisher);
  const subPc = resolvePc(engine?.pcManager?.subscriber) ?? resolvePc(engine?.subscriber);

  const now = performance.now();
  const allStats = new Map();
  // Namespace each PC's stats to prevent ID collisions (pub vs sub generate independent IDs).
  async function collectPc(pc, prefix) {
    if (!pc) return;
    try {
      (await pc.getStats()).forEach((v, k) => {
        const id = prefix + k;
        allStats.set(id, { ...v, id, codecId: v.codecId ? prefix + v.codecId : undefined });
      });
    } catch (e) {}
  }
  await Promise.all([collectPc(pubPc, 'p:'), collectPc(subPc, 's:')]);

  function codecMime(codecId) {
    const c = allStats.get(codecId);
    return c ? (c.mimeType || '').split('/')[1] || '' : '';
  }

  function trackDeltas(statId, bytes, frames) {
    const prev = prevRtcStats[statId];
    const dt = prev?.ts ? (now - prev.ts) / 1000 : null;
    const bitrate = (dt && dt > 0 && prev.bytes != null && bytes != null)
      ? Math.round((bytes - prev.bytes) * 8 / dt / 1000) : null;
    const fps = (dt && dt > 0 && prev.frames != null && frames != null)
      ? Math.round((frames - prev.frames) / dt) : null;
    prevRtcStats[statId] = { ts: now, bytes, frames };
    return { bitrate, fps };
  }

  function fmtKbps(kbps) {
    if (kbps == null || kbps <= 0) return '—';
    return kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : kbps + ' kbps';
  }

  // ── Outbound (what we send) ──
  // LiveKit simulcast produces multiple outbound-rtp video entries (one per layer).
  // Aggregate: sum bitrates, pick resolution/fps from the highest-bitrate active layer.
  const sendVideoLayers = [], sendAudio = [];
  for (const stat of allStats.values()) {
    if (stat.type !== 'outbound-rtp') continue;
    const { bitrate, fps } = trackDeltas(stat.id, stat.bytesSent, stat.framesEncoded ?? null);
    if (stat.kind === 'video') {
      sendVideoLayers.push({ width: stat.frameWidth, height: stat.frameHeight, fps, bitrate, codec: codecMime(stat.codecId) });
    } else {
      sendAudio.push({ bitrate, codec: codecMime(stat.codecId) });
    }
  }
  const sendVideo = [];
  if (sendVideoLayers.length) {
    const totalBitrate = sendVideoLayers.some(v => v.bitrate != null)
      ? sendVideoLayers.reduce((s, v) => s + (v.bitrate || 0), 0) : null;
    const best = sendVideoLayers.reduce((a, b) => (b.bitrate || 0) > (a.bitrate || 0) ? b : a, sendVideoLayers[0]);
    const maxFps = sendVideoLayers.reduce((m, v) => Math.max(m, v.fps || 0), 0);
    sendVideo.push({ width: best.width, height: best.height, fps: maxFps || null, bitrate: totalBitrate, codec: best.codec });
  }

  // ── Remote-inbound (server feedback: loss on our outgoing streams) ──
  let outLossPct = null;
  for (const stat of allStats.values()) {
    if (stat.type !== 'remote-inbound-rtp') continue;
    if (stat.fractionLost != null && outLossPct == null) {
      outLossPct = (stat.fractionLost * 100).toFixed(1);
    }
  }

  // ── Inbound (what we receive) ──
  const recvVideo = [], recvAudio = [];
  for (const stat of allStats.values()) {
    if (stat.type !== 'inbound-rtp') continue;
    const { bitrate, fps } = trackDeltas(stat.id, stat.bytesReceived, stat.framesDecoded ?? null);
    const total = (stat.packetsReceived || 0) + (stat.packetsLost || 0);
    const loss = total > 10 ? ((stat.packetsLost || 0) / total * 100).toFixed(1) : null;
    const jitter = stat.jitter != null ? Math.round(stat.jitter * 1000) : null;
    if (stat.kind === 'video') {
      recvVideo.push({
        width: stat.frameWidth, height: stat.frameHeight,
        fps, bitrate, codec: codecMime(stat.codecId), loss, jitter,
      });
    } else {
      recvAudio.push({ bitrate, codec: codecMime(stat.codecId), loss, jitter });
    }
  }

  // ── Connection path info ──
  let connType = null, connProto = null;
  for (const stat of allStats.values()) {
    if (stat.type === 'candidate-pair' && stat.nominated) {
      const local = allStats.get(stat.localCandidateId);
      if (local) {
        connType = local.candidateType === 'relay' ? 'TURN relay'
                 : local.candidateType === 'srflx' ? 'STUN (srflx)'
                 : 'direct';
        connProto = (local.protocol || '').toUpperCase();
      }
      break;
    }
  }

  // ── Build HTML ──
  function row(label, val) {
    return `<div class="stats-row"><span class="stats-label">${label}</span><span class="stats-val">${val}</span></div>`;
  }
  function section(title) {
    return `<div class="stats-section-title">${title}</div>`;
  }

  let html = '';

  if (sendVideo.length || sendAudio.length) {
    html += section('Send');
    for (const v of sendVideo) {
      const parts = [];
      if (v.width && v.height) parts.push(`${v.width}×${v.height}`);
      if (v.fps != null && v.fps > 0) parts.push(`${v.fps} fps`);
      parts.push(fmtKbps(v.bitrate));
      if (v.codec) parts.push(v.codec.toUpperCase());
      html += row('Video', parts.join(' &middot; '));
    }
    for (const a of sendAudio) {
      const codec = a.codec || (audioFormat === 'pcm' ? 'PCM' : 'Opus');
      html += row('Audio', `${fmtKbps(a.bitrate)} &middot; ${codec.toUpperCase()}`);
    }
    if (outLossPct != null) html += row('Loss', `${outLossPct}%`);
  }

  if (recvVideo.length || recvAudio.length) {
    html += section('Receive');
    for (let i = 0; i < recvVideo.length; i++) {
      const v = recvVideo[i];
      const parts = [];
      if (v.width && v.height) parts.push(`${v.width}×${v.height}`);
      if (v.fps != null && v.fps > 0) parts.push(`${v.fps} fps`);
      parts.push(fmtKbps(v.bitrate));
      if (v.codec) parts.push(v.codec.toUpperCase());
      if (v.loss != null) parts.push(`${v.loss}% loss`);
      if (v.jitter != null) parts.push(`${v.jitter}ms jitter`);
      const label = recvVideo.length > 1 ? `Video ${i + 1}` : 'Video';
      html += row(label, parts.join(' &middot; '));
    }
    for (let i = 0; i < recvAudio.length; i++) {
      const a = recvAudio[i];
      const parts = [fmtKbps(a.bitrate)];
      if (a.codec) parts.push(a.codec.toUpperCase());
      if (a.loss != null) parts.push(`${a.loss}% loss`);
      if (a.jitter != null) parts.push(`${a.jitter}ms jitter`);
      const label = recvAudio.length > 1 ? `Audio ${i + 1}` : 'Audio';
      html += row(label, parts.join(' &middot; '));
    }
  }

  html += section('Connection');
  html += row('RTT', localRttMs != null ? `${localRttMs} ms` : '—');
  if (connType) html += row('Path', connProto ? `${connType} &middot; ${connProto}` : connType);
  html += row('Capture', audioFormat === 'pcm' ? 'PCM (lossless)' : 'Opus (fallback)');

  if (!sendVideo.length && !sendAudio.length && !recvVideo.length && !recvAudio.length && !pubPc && !subPc) {
    html = '<div class="stats-empty">WebRTC stats unavailable in this browser/version</div>' + html;
  }

  content.innerHTML = html || '<div class="stats-empty">Gathering stats…</div>';
}

// ── Timer ─────────────────────────────────────────────────────────────────────

function saveTimerQueue() {
  try { localStorage.setItem(TIMER_QUEUE_KEY, JSON.stringify(timerQueue)); } catch (e) {}
}

function loadTimerQueue() {
  try {
    const raw = localStorage.getItem(TIMER_QUEUE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        timerQueue.length = 0;
        parsed.forEach(t => timerQueue.push({ name: String(t.name || ''), duration: Math.max(1, parseInt(t.duration) || 60), notes: String(t.notes || '') }));
      }
    }
  } catch (e) {}
}

function setupTimerBar() {
  try {
    const v = localStorage.getItem(TIMER_SHOW_KEY);
    if (v !== null) timerShowTime = v !== 'false';
  } catch (e) {}
  applyTimerShowTime();

  try {
    const p = localStorage.getItem(TIMER_POS_KEY);
    if (p === 'bottom' || p === 'top') timerPosition = p;
  } catch (e) {}
  applyTimerPosition();

  try {
    timerCollapsed = localStorage.getItem(TIMER_COLLAPSE_KEY) === 'true';
  } catch (e) {}
  applyTimerCollapsed();

  btnTimerCollapse?.addEventListener('click', e => {
    e.stopPropagation();
    timerCollapsed = !timerCollapsed;
    try { localStorage.setItem(TIMER_COLLAPSE_KEY, String(timerCollapsed)); } catch (e) {}
    applyTimerCollapsed();
  });

  btnTimerEye?.addEventListener('click', e => {
    e.stopPropagation();
    timerShowTime = !timerShowTime;
    try { localStorage.setItem(TIMER_SHOW_KEY, String(timerShowTime)); } catch (e) {}
    applyTimerShowTime();
  });

  btnTimerPos?.addEventListener('click', e => {
    e.stopPropagation();
    timerPosition = timerPosition === 'bottom' ? 'top' : 'bottom';
    try { localStorage.setItem(TIMER_POS_KEY, timerPosition); } catch (e) {}
    applyTimerPosition();
  });

  btnTimerPopout?.addEventListener('click', e => {
    e.stopPropagation();
    openTimerPopout();
  });

  loadTimerQueue();
  renderTimerQueue();
}

function applyTimerPosition() {
  if (!timerBar) return;
  timerBar.classList.toggle('timer-pos-bottom', timerPosition === 'bottom');
  if (btnTimerPos) btnTimerPos.title = timerPosition === 'bottom' ? 'Move timer to top' : 'Move timer to bottom';
}

function applyTimerCollapsed() {
  if (!timerBar) return;
  timerBar.classList.toggle('timer-collapsed', timerCollapsed);
  if (btnTimerCollapse) btnTimerCollapse.title = timerCollapsed ? 'Expand timer' : 'Collapse timer';
}

// O: pop the timer out, or dock it back if it's already out.
function toggleTimerPopout() {
  if (timerPopoutWin && !timerPopoutWin.closed) {
    timerPopoutWin.close();
    timerPopoutWatcher && clearInterval(timerPopoutWatcher);
    timerPopoutWatcher = null;
    timerPopoutWin = null;
    timerBar?.classList.remove('popped-out');
    return;
  }
  openTimerPopout();
}

function openTimerPopout() {
  if (timerPopoutWin && !timerPopoutWin.closed) {
    timerPopoutWin.focus();
    return;
  }
  // A real same-origin page (not document.write into about:blank) so the
  // popout has its own UI and can drive this window's timer functions via
  // window.opener. All timer state stays here; the popout only renders
  // snapshots and calls back in.
  const size = IS_HOST ? 'width=480,height=620' : 'width=420,height=300';
  timerPopoutWin = window.open('/static/timer-popout.html', 'podbooth-timer-popout', `${size},menubar=no,toolbar=no,location=no,status=no`);
  if (!timerPopoutWin) { showToast('Pop-out blocked — allow pop-ups for this site'); return; }

  timerBar?.classList.add('popped-out');
  clearInterval(timerPopoutWatcher);
  // window.open gives us no reliable cross-window "closed" event, so poll —
  // as soon as the user closes the pop-out, put the timer back in the main
  // studio UI rather than leaving it hidden with no way to see it.
  timerPopoutWatcher = setInterval(() => {
    if (!timerPopoutWin || timerPopoutWin.closed) {
      clearInterval(timerPopoutWatcher);
      timerPopoutWatcher = null;
      timerPopoutWin = null;
      timerBar?.classList.remove('popped-out');
    }
  }, 500);
}

function timerPopoutSnapshot() {
  const barHidden = !timerBar || timerBar.classList.contains('hidden');
  const color = ['red', 'yellow', 'green'].find(c => timerBar?.classList.contains('timer-' + c)) || 'green';
  const snap = {
    isHost:    IS_HOST,
    active:    !barHidden,
    expired:   !!timerBar?.classList.contains('timer-expired'),
    color,
    topic:     timerTopicEl?.textContent || '',
    count:     timerCountEl?.textContent || '',
    progress:  parseFloat(timerProgressEl?.style.width) || 0,
    notesHtml: barHidden ? '' : (timerNotesEl?.innerHTML || ''),
    paused:    false,
    queue:     [],
    activeIndex: -1,
    yellowAt:  timerThresholds.yellow,
    redAt:     timerThresholds.red,
  };
  if (IS_HOST) {
    snap.paused      = timerState.paused;
    snap.activeIndex = timerState.active ? timerState.topicIndex : -1;
    snap.queue       = timerQueue.map(t => ({ name: t.name, duration: t.duration, notes: t.notes, durLabel: fmtTime(t.duration) }));
  }
  return snap;
}

function pushTimerPopoutState() {
  if (!timerPopoutWin || timerPopoutWin.closed) return;
  // The page may still be loading; it calls back here once it has loaded.
  if (typeof timerPopoutWin.renderTimer !== 'function') return;
  try { timerPopoutWin.renderTimer(timerPopoutSnapshot()); } catch (e) {}
}

// ── Queue/threshold mutations used by the pop-out (host only) ──

function timerUpsertTopic(index, topic) {
  if (!IS_HOST) return;
  const t = { name: String(topic.name || '').slice(0, 60), duration: Math.max(1, parseInt(topic.duration) || 60), notes: String(topic.notes || '').slice(0, 500) };
  if (!t.name) return;
  if (index >= 0 && index < timerQueue.length) {
    // Editing the running topic's duration shifts the live countdown by the same amount
    if (timerState.active && index === timerState.topicIndex && t.duration !== timerQueue[index].duration) {
      const delta = t.duration - timerQueue[index].duration;
      if (!timerState.expired) timerState.remaining = Math.max(1, timerState.remaining + delta);
      timerState.total = t.duration;
    }
    timerQueue[index] = t;
  } else timerQueue.push(t);
  saveTimerQueue();
  // A running topic's name/notes may have just changed
  if (timerState.active) { updateTimerBar(); broadcastTimerState(); }
  renderTimerQueue();
}

function timerRemoveTopic(i) {
  if (!IS_HOST || i < 0 || i >= timerQueue.length) return;
  let shifted = false;
  if (timerState.active) {
    if (i === timerState.topicIndex) timerStopAll();
    else if (i < timerState.topicIndex) { timerState.topicIndex--; shifted = true; }
  }
  if (timerEditIndex === i) cancelEditTopic();
  else if (timerEditIndex > i) timerEditIndex--;
  timerQueue.splice(i, 1);
  saveTimerQueue();
  // The running topic is now at a new index — refresh the bar and guests only
  // once the queue itself has changed, or they'd read the old array.
  if (shifted) { updateTimerBar(); broadcastTimerState(); }
  renderTimerQueue();
}

// Replace the whole queue (Outline sync). Persists it, and stops a running
// timer first since its topic index would otherwise point into the new list.
function replaceTimerQueue(topics) {
  if (timerState.active) {
    timerStopAll();
    showToast('Timer stopped — the topic list was replaced');
  }
  if (timerEditIndex >= 0) cancelEditTopic();
  timerQueue.splice(0, timerQueue.length, ...topics.map(t => ({
    name: String(t.name || ''), duration: Math.max(1, parseInt(t.duration) || 60), notes: String(t.notes || ''),
  })));
  saveTimerQueue();
  renderTimerQueue();
}

function timerSetThresholds(yellow, red) {
  if (!IS_HOST) return;
  // Invalid/blank input keeps the current value (the pop-out re-syncs its boxes)
  timerThresholds.yellow = Math.max(1, yellow || timerThresholds.yellow);
  timerThresholds.red    = Math.max(1, red    || timerThresholds.red);
  if (timerYellowIn) timerYellowIn.value = timerThresholds.yellow;
  if (timerRedIn)    timerRedIn.value    = timerThresholds.red;
  updateTimerBar();
}

function setupTimerControls() {
  btnTimerBtn?.addEventListener('click', e => {
    e.stopPropagation();
    const open = timerPanel?.style.display !== 'none';
    closeAllPanels();
    if (!open) { if (timerPanel) timerPanel.style.display = 'flex'; btnTimerBtn?.classList.add('active'); }
  });
  timerPanel?.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', () => {
    if (timerPanel && timerPanel.style.display !== 'none') {
      timerPanel.style.display = 'none';
      btnTimerBtn?.classList.remove('active');
    }
  });

  // Lets the host open the pop-out (and enter topics there) before any timer
  // is running — the bar's own pop-out button is hidden until one is.
  btnTimerPopoutPanel?.addEventListener('click', e => {
    e.stopPropagation();
    closeAllPanels();
    openTimerPopout();
  });

  btnTimerSettings?.addEventListener('click', e => {
    e.stopPropagation();
    const open = timerThresholdsEl?.style.display !== 'none';
    if (timerThresholdsEl) timerThresholdsEl.style.display = open ? 'none' : 'flex';
    btnTimerSettings.classList.toggle('active', !open);
  });

  timerYellowIn?.addEventListener('change', () => {
    timerThresholds.yellow = Math.max(1, parseInt(timerYellowIn.value) || 120);
    timerYellowIn.value = timerThresholds.yellow;
    updateTimerBar();
  });
  timerRedIn?.addEventListener('change', () => {
    timerThresholds.red = Math.max(1, parseInt(timerRedIn.value) || 60);
    timerRedIn.value = timerThresholds.red;
    updateTimerBar();
  });

  btnTimerAddTrigger?.addEventListener('click', () => openAddForm());
  btnTimerAdd?.addEventListener('click', addQueueTopic);
  btnTimerCancel?.addEventListener('click', cancelEditTopic);
  timerAddName?.addEventListener('keydown', e => { if (e.key === 'Enter') addQueueTopic(); });

  btnTimerSS?.addEventListener('click', timerStartStop);
  btnTimerP30?.addEventListener('click', timerPlus30);
  btnTimerSkip?.addEventListener('click', timerSkip);
  btnTimerStop?.addEventListener('click', timerStopAll);

  syncTimerButtons();
}

function openAddForm() {
  if (timerAddFormEl) timerAddFormEl.style.display = 'flex';
  if (btnTimerAddTrigger) btnTimerAddTrigger.style.display = 'none';
  timerAddName?.focus();
  timerAddFormEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closeAddForm() {
  if (timerAddFormEl) timerAddFormEl.style.display = 'none';
  if (btnTimerAddTrigger) btnTimerAddTrigger.style.display = '';
}

function addQueueTopic() {
  const name   = timerAddName?.value.trim();
  const durMin = parseFloat(timerAddDur?.value);
  if (!name || !durMin || durMin <= 0) { showToast('Enter a name and duration'); return; }
  const notes = timerAddNotes?.value.trim() || '';
  if (timerEditIndex >= 0 && timerEditIndex < timerQueue.length) {
    timerQueue[timerEditIndex] = { name, duration: Math.round(durMin * 60), notes };
    cancelEditTopic();
  } else {
    timerQueue.push({ name, duration: Math.round(durMin * 60), notes });
    if (timerAddName)  timerAddName.value  = '';
    if (timerAddDur)   timerAddDur.value   = '';
    if (timerAddNotes) timerAddNotes.value = '';
    closeAddForm();
  }
  saveTimerQueue();
  renderTimerQueue();
}

function startEditTopic(i) {
  timerEditIndex = i;
  const topic = timerQueue[i];
  if (timerAddName)  timerAddName.value  = topic.name;
  if (timerAddDur)   timerAddDur.value   = String(topic.duration / 60);
  if (timerAddNotes) timerAddNotes.value = topic.notes;
  if (btnTimerAdd)   btnTimerAdd.textContent = 'Save Changes';
  if (btnTimerCancel) btnTimerCancel.style.display = '';
  openAddForm();
}

function cancelEditTopic() {
  timerEditIndex = -1;
  if (timerAddName)   timerAddName.value   = '';
  if (timerAddDur)    timerAddDur.value    = '';
  if (timerAddNotes)  timerAddNotes.value  = '';
  if (btnTimerAdd)    btnTimerAdd.textContent = 'Add Topic';
  if (btnTimerCancel) btnTimerCancel.style.display = 'none';
  closeAddForm();
}

function jumpToTopic(i) {
  if (!timerState.active || i < 0 || i >= timerQueue.length) return;
  const prevName = timerQueue[timerState.topicIndex]?.name;
  timerState.topicIndex = i;
  timerState.remaining  = timerQueue[i].duration;
  timerState.total      = timerQueue[i].duration;
  timerState.paused     = false;
  timerState.expired    = false;
  timerState.overtime   = 0;
  if (!timerInterval) startTimerTick();
  if (typeof isRecording !== 'undefined' && isRecording) {
    if (prevName) createMarkerWithLabel(`End: ${prevName}`);
    setTimeout(() => createMarkerWithLabel(`Start: ${timerQueue[i].name}`), 1000);
  }
  broadcastTimerState();
  updateTimerBar();
  syncTimerButtons();
  renderTimerQueue();
}

function renderTimerQueue() {
  pushTimerPopoutState();
  if (!timerQueueEl) return;
  // If the topic being edited was removed, clean up the form
  if (timerEditIndex >= timerQueue.length) cancelEditTopic();

  timerQueueEl.innerHTML = '';
  if (!timerQueue.length) {
    const empty = document.createElement('div');
    empty.className = 'timer-queue-empty';
    empty.textContent = 'No topics yet';
    timerQueueEl.appendChild(empty);
    return;
  }
  let dragSrcIndex = -1;

  timerQueue.forEach((topic, i) => {
    const isActive  = timerState.active && timerState.topicIndex === i;
    const isEditing = timerEditIndex === i;
    const row = document.createElement('div');
    row.className = 'timer-queue-row' +
      (isActive  ? ' active'  : '') +
      (isEditing ? ' editing' : '');
    row.draggable = !timerState.active;
    row.dataset.idx = i;

    const dragHandle = document.createElement('span');
    dragHandle.className = 'timer-queue-drag';
    dragHandle.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>`;
    dragHandle.title = 'Drag to reorder';

    const numEl = document.createElement('span');
    numEl.className = 'timer-queue-num';
    numEl.textContent = (i + 1) + '.';

    const nameEl = document.createElement('span');
    nameEl.className = 'timer-queue-name';
    nameEl.textContent = topic.name;

    const durEl = document.createElement('span');
    durEl.className = 'timer-queue-dur';
    durEl.textContent = fmtTime(topic.duration);

    // Jump to this topic (only when timer is running)
    if (timerState.active) {
      row.classList.add('jumpable');
      row.title = isActive ? 'Currently active' : 'Switch to this topic';
      row.addEventListener('click', e => {
        if (e.target.closest('button')) return;
        if (!isActive) jumpToTopic(i);
      });
    }

    if (!timerState.active) {
      row.addEventListener('dragstart', e => {
        dragSrcIndex = i;
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        timerQueueEl.querySelectorAll('.timer-queue-row').forEach(r => r.classList.remove('drag-over'));
      });
      row.addEventListener('dragover', e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        timerQueueEl.querySelectorAll('.timer-queue-row').forEach(r => r.classList.remove('drag-over'));
        if (i !== dragSrcIndex) row.classList.add('drag-over');
      });
      row.addEventListener('drop', e => {
        e.preventDefault();
        if (dragSrcIndex < 0 || dragSrcIndex === i) return;
        const [moved] = timerQueue.splice(dragSrcIndex, 1);
        timerQueue.splice(i, 0, moved);
        dragSrcIndex = -1;
        saveTimerQueue();
        renderTimerQueue();
      });
    }

    const editBtn = document.createElement('button');
    editBtn.className = 'timer-queue-edit';
    editBtn.title = 'Edit';
    editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>`;
    editBtn.addEventListener('click', () => startEditTopic(i));

    const rmBtn = document.createElement('button');
    rmBtn.className = 'timer-queue-remove';
    rmBtn.textContent = '×';
    rmBtn.title = 'Remove';
    rmBtn.addEventListener('click', () => {
      const msg = isActive
        ? `"${topic.name}" is ${timerState.paused ? 'paused' : 'currently running'}. Remove it anyway?`
        : `Remove "${topic.name}" from the queue?`;
      if (!confirm(msg)) return;
      timerRemoveTopic(i);
    });

    row.append(dragHandle, numEl, nameEl, durEl, editBtn, rmBtn);
    timerQueueEl.appendChild(row);
  });
}

function timerStartStop() {
  if (!timerState.active) {
    if (!timerQueue.length) { showToast('Add topics first'); return; }
    timerState.topicIndex = 0;
    timerState.remaining  = timerQueue[0].duration;
    timerState.total      = timerQueue[0].duration;
    timerState.active     = true;
    timerState.paused     = false;
    timerState.expired    = false;
    timerState.overtime   = 0;
    startTimerTick();
    if (typeof isRecording !== 'undefined' && isRecording)
      createMarkerWithLabel(`Start: ${timerQueue[0].name}`);
  } else if (timerState.expired) {
    // Restart the current topic with its original duration
    const i = timerState.topicIndex;
    timerState.remaining = timerQueue[i]?.duration ?? timerState.total;
    timerState.total     = timerState.remaining;
    timerState.expired   = false;
    timerState.paused    = false;
    timerState.overtime  = 0;
    startTimerTick();
  } else if (timerState.paused) {
    timerState.paused = false;
    startTimerTick();
  } else {
    timerState.paused = true;
    clearInterval(timerInterval);
    timerInterval = null;
  }
  broadcastTimerState();
  updateTimerBar();
  syncTimerButtons();
  renderTimerQueue();
}

function timerPlus30() {
  if (!timerState.active) return;
  timerState.remaining += 30;
  broadcastTimerState();
  updateTimerBar();
}

function timerSkip() {
  if (!timerState.active) return;
  const next = timerState.topicIndex + 1;
  if (next >= timerQueue.length) {
    timerStopAll();
    showToast('Timer queue finished');
    return;
  }
  const prevName = timerQueue[timerState.topicIndex]?.name;
  timerState.topicIndex = next;
  timerState.remaining  = timerQueue[next].duration;
  timerState.total      = timerQueue[next].duration;
  timerState.paused     = false;
  timerState.expired    = false;
  timerState.overtime   = 0;
  if (!timerInterval) startTimerTick();
  if (typeof isRecording !== 'undefined' && isRecording) {
    if (prevName) createMarkerWithLabel(`End: ${prevName}`);
    setTimeout(() => createMarkerWithLabel(`Start: ${timerQueue[next].name}`), 1000);
  }
  broadcastTimerState();
  updateTimerBar();
  syncTimerButtons();
  renderTimerQueue();
}

function timerStopAll() {
  clearInterval(timerInterval);
  timerInterval = null;
  if (typeof isRecording !== 'undefined' && isRecording && timerState.active) {
    const name = timerQueue[timerState.topicIndex]?.name;
    if (name) createMarkerWithLabel(`End: ${name}`);
  }
  timerState = { active: false, paused: false, expired: false, topicIndex: -1, remaining: 0, total: 0 };
  broadcastTimerState();
  updateTimerBar();
  syncTimerButtons();
  renderTimerQueue();
}

function startTimerTick() {
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    if (timerState.expired) {
      timerState.overtime++;
      broadcastTimerState();
      updateTimerBar();
      return;
    }
    if (timerState.remaining > 0) {
      timerState.remaining--;
      if (timerState.remaining === 0) {
        timerState.expired  = true;
        timerState.overtime = 0;
        broadcastTimerState();
        updateTimerBar();
        syncTimerButtons();
        renderTimerQueue();
        return;
      }
    }
    broadcastTimerState();
    updateTimerBar();
  }, 1000);
}

function broadcastTimerState() {
  const i     = timerState.topicIndex;
  const topic = timerState.active && i >= 0 && i < timerQueue.length ? timerQueue[i] : null;
  broadcastData({
    type:       'timer_update',
    active:     timerState.active,
    paused:     timerState.paused,
    expired:    timerState.expired,
    topicName:  topic?.name  || '',
    topicNotes: topic?.notes || '',
    remaining:  timerState.remaining,
    overtime:   timerState.overtime,
    total:      timerState.total,
    yellowAt:   timerThresholds.yellow,
    redAt:      timerThresholds.red,
  });
}

function applyTimerUpdate(msg) {
  timerThresholds.yellow = msg.yellowAt ?? timerThresholds.yellow;
  timerThresholds.red    = msg.redAt    ?? timerThresholds.red;

  if (!msg.active) {
    timerBar?.classList.add('hidden');
    setTimerNotes('');
    pushTimerPopoutState();
    return;
  }
  timerBar?.classList.remove('hidden');
  if (timerTopicEl) timerTopicEl.textContent = msg.topicName;
  setTimerNotes(msg.topicNotes);
  if (timerCountEl) {
    timerCountEl.textContent = msg.expired
      ? '+' + fmtTime(msg.overtime ?? 0)
      : fmtTime(msg.remaining);
  }
  if (timerProgressEl && msg.total > 0) {
    timerProgressEl.style.width = msg.expired ? '0%' : ((msg.remaining / msg.total) * 100) + '%';
  }
  colorTimerBar(msg.remaining, msg.yellowAt, msg.redAt, msg.expired);
  pushTimerPopoutState();
}

function _renderMd(text) {
  if (!text) return '';
  const esc = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const inline = s => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>');
  const lines = text.split('\n');
  const out = [];
  const listStack = []; // stack of indent levels
  const closeListsTo = (targetDepth) => {
    while (listStack.length > 0 && listStack[listStack.length - 1] > targetDepth) {
      out.push('</ul>');
      listStack.pop();
    }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const h3 = line.match(/^###\s+(.+)/);
    const h2 = line.match(/^##\s+(.+)/);
    const li  = line.match(/^(\s*)[*\-]\s+(.+)/);
    if (h2) {
      closeListsTo(-1);
      out.push(`<div class="md-h2">${inline(h2[1])}</div>`);
    } else if (h3) {
      closeListsTo(-1);
      out.push(`<div class="md-h3">${inline(h3[1])}</div>`);
    } else if (li) {
      const depth = li[1].length;
      const currentDepth = listStack.length > 0 ? listStack[listStack.length - 1] : -1;
      if (depth > currentDepth) {
        out.push('<ul>');
        listStack.push(depth);
      } else if (depth < currentDepth) {
        closeListsTo(depth);
      }
      out.push(`<li>${inline(li[2])}</li>`);
    } else {
      closeListsTo(-1);
      if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeListsTo(-1);
  return out.join('');
}

function updateTimerBar() {
  const i     = timerState.topicIndex;
  const topic = timerState.active && i >= 0 && i < timerQueue.length ? timerQueue[i] : null;
  if (!timerState.active || !topic) {
    timerBar?.classList.add('hidden');
    setTimerNotes('');
    pushTimerPopoutState();
    return;
  }
  timerBar?.classList.remove('hidden');
  if (timerTopicEl) timerTopicEl.textContent = topic.name;
  setTimerNotes(topic.notes);
  if (timerCountEl) {
    timerCountEl.textContent = timerState.expired
      ? '+' + fmtTime(timerState.overtime)
      : fmtTime(timerState.remaining);
  }
  if (timerProgressEl && timerState.total > 0) {
    timerProgressEl.style.width = timerState.expired ? '0%' : ((timerState.remaining / timerState.total) * 100) + '%';
  }
  colorTimerBar(timerState.remaining, timerThresholds.yellow, timerThresholds.red, timerState.expired);
  pushTimerPopoutState();
}

function colorTimerBar(remaining, yellowAt, redAt, expired) {
  if (!timerBar) return;
  timerBar.classList.remove('timer-green', 'timer-yellow', 'timer-red', 'timer-expired');
  if (expired) {
    timerBar.classList.add('timer-red', 'timer-expired');
  } else if (remaining <= redAt) {
    timerBar.classList.add('timer-red');
  } else if (remaining <= yellowAt) {
    timerBar.classList.add('timer-yellow');
  } else {
    timerBar.classList.add('timer-green');
  }
}

function applyTimerShowTime() {
  if (timerCountEl) timerCountEl.style.display = timerShowTime ? '' : 'none';
  if (btnTimerEye) {
    btnTimerEye.title = timerShowTime ? 'Hide time' : 'Show time';
    btnTimerEye.classList.toggle('inactive', !timerShowTime);
  }
}

function setTimerNotes(notes) {
  if (!timerNotesEl) return;
  const hasNotes = !!notes;
  timerNotesEl.dataset.hasNotes = String(hasNotes);
  timerNotesEl.innerHTML = hasNotes ? _renderMd(notes) : '';
  timerNotesEl.style.display = hasNotes ? '' : 'none';
}

const TIMER_ICON_PLAY  = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
const TIMER_ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16"/><rect x="14" y="4" width="5" height="16"/></svg>';
const TIMER_ICON_RESTART = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>';

function syncTimerButtons() {
  if (!btnTimerSS) return;
  if (!timerState.active) {
    btnTimerSS.innerHTML = TIMER_ICON_PLAY;
    btnTimerSS.title = 'Start [P]';
    btnTimerSS.classList.remove('active');
    btnTimerSkip?.classList.remove('active');
  } else if (timerState.expired) {
    btnTimerSS.innerHTML = TIMER_ICON_RESTART;
    btnTimerSS.title = 'Restart topic [P]';
    btnTimerSS.classList.remove('active');
    btnTimerSkip?.classList.add('active'); // prompt host to advance
  } else if (timerState.paused) {
    btnTimerSS.innerHTML = TIMER_ICON_PLAY;
    btnTimerSS.title = 'Resume [P]';
    btnTimerSS.classList.add('active');
    btnTimerSkip?.classList.remove('active');
  } else {
    btnTimerSS.innerHTML = TIMER_ICON_PAUSE;
    btnTimerSS.title = 'Pause [P]';
    btnTimerSS.classList.add('active');
    btnTimerSkip?.classList.remove('active');
  }
  if (btnTimerSkip) btnTimerSkip.disabled = !timerState.active;
  if (btnTimerStop) btnTimerStop.disabled = !timerState.active;
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
