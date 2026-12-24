// ── Debug logging ─────────────────────────────────────────────────────────────
// Re-added after being deleted in a "remove debug code" pass that missed the
// ~40 call sites still using it across this file and upload.js, leaving every
// one of them throwing ReferenceError on first call.

function recLog(fmt, ...args) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[rec ${identity || '?'}] ${ts} ${fmt}`, ...args);
}

// ── Recording countdown ───────────────────────────────────────────────────────

function showCountdown() {
  return new Promise(resolve => {
    const overlay = document.getElementById('countdown-overlay');
    const numEl   = document.getElementById('countdown-number');
    overlay.classList.remove('hidden');
    let count = 3;
    function tick() {
      numEl.textContent = count;
      numEl.style.animation = 'none';
      void numEl.offsetWidth; // force reflow to restart CSS animation
      numEl.style.animation = '';
      if (count === 1) {
        setTimeout(() => { overlay.classList.add('hidden'); resolve(); }, 1000);
        return;
      }
      count--;
      setTimeout(tick, 1000);
    }
    tick();
  });
}

// ── Recording control (host) ─────────────────────────────────────────────────

// Bounded: stopRecording awaits this (and the broadcast) before it stops the
// local recorder and starts the upload pass, so an unanswered request here
// must not be able to hold the host's own upload hostage.
const STOP_STEP_TIMEOUT_MS = 10 * 1000;

async function _postRecordingAction(action) {
  await _fetchWithTimeout(`/api/session/${SESSION_ID}/recording`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host_token: HOST_TOKEN, action }),
  }, STOP_STEP_TIMEOUT_MS);
}

// Resolves/rejects with `promise`, or rejects after `ms` — for steps (like a
// LiveKit data-channel publish) that have no timeout of their own.
function _withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function startRecording() {
  if (btnRecord) btnRecord.disabled = true;
  await _postRecordingAction('start');
  await broadcastData({ type: 'recording_started' });
  await showCountdown();
  if (btnRecord) btnRecord.disabled = false;
  setRecordingUI(true);
  await startLocalRecording();
  _scheduleAutoSyncBeep();
}


// Stops this tab's own capture and uploads whatever it has — no server call,
// no broadcast. This is what a guest does on receiving 'recording_stopped'
// (the host already told the server and everyone else), and it's also the
// right thing for a guest whose own storage just failed: that failure is
// local to this tab and must not be reported to the server or broadcast to
// other participants as if this tab were the host stopping the session.
async function stopLocalRecordingAndUpload() {
  await stopLocalRecording();
  setRecordingUI(false);
  showLocalUploadButton();
  await waitForUploads();
}

// Called from enqueueChunk (upload.js) when a chunk couldn't be persisted
// anywhere — neither FSA nor IndexedDB. At that point the recording is
// already missing data, so there's nothing to protect by continuing to
// capture; stop immediately and tell the user rather than let them discover
// a corrupt take at playback. Idempotent — a burst of chunks can all fail
// for the same underlying reason (e.g. disk full) before the first stop
// finishes.
let _fatalRecordingErrorHandled = false;
async function handleFatalRecordingError(trackType, error) {
  if (_fatalRecordingErrorHandled) return;
  _fatalRecordingErrorHandled = true;
  console.error(`handleFatalRecordingError: ${trackType} chunk lost, stopping recording:`, error);
  showToast?.(`Recording storage failed (${trackType}) — recording stopped to avoid losing more data`);
  if (!isRecording) return;
  // Only the host's stopRecording() is allowed to tell the server and
  // broadcast 'recording_stopped' to everyone else — a guest's local storage
  // failure only affects this tab's own capture.
  if (IS_HOST) {
    await stopRecording();
  } else {
    await stopLocalRecordingAndUpload();
  }
}

// The pre-flight quota check (idbCheckQuota above) is only a snapshot — a
// long recording can run storage down over time (other tabs writing to the
// same origin's quota, the OS evicting space, another app filling the
// disk), and the user should hear about that well before it turns into a
// silent chunk-write failure. Poll periodically for the rest of the
// recording rather than only checking once at the start.
const QUOTA_MONITOR_INTERVAL_MS = 30 * 1000;
let _quotaMonitorTimer = null;
let _quotaWarned = false;

function _startQuotaMonitor() {
  _quotaWarned = false;
  _stopQuotaMonitor();
  if (typeof idbCheckQuota !== 'function') return;
  _quotaMonitorTimer = setInterval(async () => {
    const low = await idbCheckQuota();
    if (low && !_quotaWarned) {
      _quotaWarned = true;
      const pct = Math.round((low.usage / low.quota) * 100);
      const freeMb = Math.round((low.free ?? (low.quota - low.usage)) / (1024 * 1024));
      console.warn(`Storage quota critically low (${pct}% used, ${freeMb} MB free) during recording`);
      showToast?.(`Storage almost full (${freeMb} MB free) — free up space or stop soon to avoid losing data`);
    } else if (!low) {
      _quotaWarned = false; // re-arm in case it dips low again later
    }
  }, QUOTA_MONITOR_INTERVAL_MS);
}

function _stopQuotaMonitor() {
  if (_quotaMonitorTimer) { clearInterval(_quotaMonitorTimer); _quotaMonitorTimer = null; }
}

async function stopRecording() {
  if (btnStopRec) btnStopRec.disabled = true;
  // Local capture and the upload pass must happen regardless of whether the
  // server call or broadcast succeed (or hang — both are time-bounded) — a
  // network blip here must never leave this tab's recorder running, or
  // leave the host's own recording un-uploaded while guests' go up fine.
  // Every step is logged so a missing upload can be traced afterwards.
  recLog('stopRecording: begin (epoch=%s)', recordingEpoch);
  try {
    await _postRecordingAction('stop');
  } catch (e) {
    recLog('stopRecording: server stop request failed: %s', e && e.message);
    console.warn('stopRecording: server stop request failed:', e);
  }
  try {
    await _withTimeout(broadcastData({ type: 'recording_stopped' }), STOP_STEP_TIMEOUT_MS, 'recording_stopped broadcast');
  } catch (e) {
    recLog('stopRecording: broadcast failed: %s', e && e.message);
    console.warn('stopRecording: broadcast failed:', e);
  }
  if (typeof nudgeUploadStatus === 'function') nudgeUploadStatus();
  try {
    await stopLocalRecording();
  } catch (e) {
    // Still run the upload pass below: whatever chunks were persisted are
    // worth sending even if shutting a recorder down threw.
    recLog('stopRecording: stopLocalRecording threw: %s', e && e.message);
    console.error('stopRecording: stopLocalRecording failed:', e);
  }
  // Safe to flip the UI back to "Record" before the upload pass below
  // finishes: waitForUploads captures recordingEpoch at its own entry and
  // threads it through the whole pass, so a fast retake reassigning
  // recordingEpoch here can't make this pass finalize/delete under the new
  // take's epoch. Don't reorder these without keeping that guarantee.
  setRecordingUI(false);
  // STOP is hidden now; leave it usable for a retake started during the upload.
  if (btnStopRec) btnStopRec.disabled = false;
  // Show the local-upload link right away, same as the guest path
  // (stopLocalRecordingAndUpload) — it's an independent upload flow with no
  // dependency on this recording's own upload/assembly, so it shouldn't sit
  // hidden behind waitForUploads (chunk upload + up to ~2 minutes of
  // assembly polling) just because this call happens to run on the host.
  if (typeof showLocalUploadButton === 'function') showLocalUploadButton();
  recLog('stopRecording: starting upload pass');
  await waitForUploads();
}

function setRecordingUI(recording) {
  isRecording = recording;

  topicGroup && (topicGroup.style.display = recording ? '' : 'none');
  if (!recording) {
    const popover = document.getElementById('topic-popover');
    if (popover?.classList.contains('open')) {
      popover.classList.remove('open');
      btnNewTopic?.classList.remove('active');
    }
  }
  if (IS_HOST) {
    btnRecord  && (btnRecord.style.display   = recording ? 'none' : '');
    btnStopRec && (btnStopRec.style.display  = recording ? '' : 'none');
  }

  if (recording) {
    recIndicator?.classList.add('active');
    clearInterval(recTimerInterval);
    recordingStartTime = Date.now();
    recTimerInterval = setInterval(updateRecTimer, 1000);
    startRecStatus();
  } else {
    recIndicator?.classList.remove('active');
    cumulativeElapsedMs = 0;
    clearInterval(recTimerInterval);
    if (recTime) recTime.textContent = '00:00';
    stopRecStatus();
    startFilesPoll();
  }
}

function updateRecTimer() {
  if (!recordingStartTime) return;
  const elapsed = Math.floor((Date.now() - recordingStartTime + cumulativeElapsedMs) / 1000);
  const m = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const s = String(elapsed % 60).padStart(2, '0');
  recTime.textContent = `${m}:${s}`;
}

// ── Sync beep ────────────────────────────────────────────────────────────────
// A tone written into every participant's recorded audio at the same
// server-clock instant, for the editor to line tracks up by. It is never played
// out loud: headphones and echo cancellation would keep it off other mics.
// It is generated after the mic, so it does not reflect each mic's own input
// delay: speech can still sit slightly apart once the beeps are lined up.
const AUTO_SYNC_DELAY_MS = 3000;
const SYNC_BEEP_LEAD_MS = 3500; // time for the message to arrive, plus 3-2-1
const SYNC_BEEP_MAX_DELAY_MS = 30 * 1000;
// A participant not ready when told about a beep tries again this close to it.
const SYNC_BEEP_RETRY_MS = 300;
// Time kept recording after the closing beep's instant: the tone itself, plus
// room for participants whose clock sync is a little off.
const SYNC_BEEP_TAIL_MS = 600;
let _autoSyncTimer = null;
let _syncCountdownTimers = [];
let _pendingBeeps = []; // {atMs, retryTimer} for beeps still ahead of us

function _scheduleAutoSyncBeep() {
  const epoch = recordingEpoch;
  clearTimeout(_autoSyncTimer);
  _autoSyncTimer = setTimeout(() => {
    // Not if this take was stopped (or retaken) in the meantime.
    if (isRecording && recordingEpoch === epoch) sendSyncBeep();
  }, AUTO_SYNC_DELAY_MS);
}

// Host: pick the instant, tell everyone, and do the same here.
async function sendSyncBeep() {
  if (!isRecording) return;
  if (_beepClockOffset == null) await syncServerClock();
  else if (_beepClockPaused()) await _refreshBeepClock();
  if (_beepClockOffset == null) {
    showToast('Could not send sync beep — server clock unavailable');
    return;
  }
  const atMs = Math.round(_beepClockOffset + performance.now() + SYNC_BEEP_LEAD_MS);
  broadcastData({ type: 'sync_beep', at_ms: atMs }); // not awaited: the instant is already fixed
  await scheduleSyncBeep(atMs);
  return atMs;
}

// The host's STOP button: one last beep, then the normal stop. A fatal storage
// error calls stopRecording() directly, since it can't wait.
async function stopRecordingWithBeep() {
  if (btnStopRec) btnStopRec.disabled = true;
  clearTimeout(_autoSyncTimer);
  // Not the epoch: a start still waiting for the mic assigns a new one mid-wait.
  const take = recordingStartTime;
  // Ending the session or closing the tab now would lose the beep or the stop.
  const locked = ['btn-end', 'btn-sync-beep'].map(id => document.getElementById(id)).filter(Boolean);
  const onPageHide = () => { _postRecordingAction('stop').catch(() => {}); };
  locked.forEach(el => { el.disabled = true; });
  globalThis.addEventListener?.('pagehide', onPageHide);
  try {
    // Without a clock offset there's no beep to send, and syncing now could
    // hold up the stop for many seconds.
    if (_beepClockOffset != null) {
      const atMs = await sendSyncBeep();
      if (atMs) {
        const waitMs = atMs + SYNC_BEEP_TAIL_MS - (_beepClockOffset + performance.now());
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
  } catch (e) {
    recLog('stopRecordingWithBeep: closing beep failed: %s', e && e.message);
  } finally {
    globalThis.removeEventListener?.('pagehide', onPageHide);
    locked.forEach(el => { el.disabled = false; });
  }
  // Something else (a storage failure) may have stopped this take meanwhile.
  if (!isRecording || recordingStartTime !== take) {
    if (btnStopRec) btnStopRec.disabled = false;
    return;
  }
  await stopRecording();
}

// Everyone: have the worklet write the beep at server time atMs. A beep that
// can't be placed on time is skipped, since a misplaced one would mislead.
async function scheduleSyncBeep(atMs) {
  if (_beepClockOffset == null) await syncServerClock();
  else if (_beepClockPaused()) await _refreshBeepClock();
  const delayMs = _beepDelayMs(atMs);
  if (!(delayMs > 0 && delayMs <= SYNC_BEEP_MAX_DELAY_MS)) {
    if (!isRecording) return;
    recLog('scheduleSyncBeep: skipped, offset=%s delayMs=%s', _beepClockOffset, delayMs);
    showToast('Sync beep missed on your track');
    return;
  }
  const beep = { atMs, retryTimer: null };
  _pendingBeeps = _pendingBeeps.filter(b => _beepDelayMs(b.atMs) > 0);
  _pendingBeeps.push(beep);
  if (_placeBeep(atMs)) return;
  // Still counting down to the take, or rebuilding the audio graph.
  beep.retryTimer = setTimeout(() => {
    if (!_placeBeep(atMs) && isRecording) {
      recLog('scheduleSyncBeep: skipped, no PCM capture running');
      showToast('Sync beep could not be added to your audio');
    }
  }, Math.max(0, delayMs - SYNC_BEEP_RETRY_MS));
}

function _beepDelayMs(atMs) {
  return _beepClockOffset == null ? NaN : atMs - (_beepClockOffset + performance.now());
}

// Hands a beep to the running worklet. False if audio isn't being captured.
function _placeBeep(atMs) {
  const delayMs = _beepDelayMs(atMs);
  if (!(delayMs > 0) || !isRecording || !pcmCapturing || !pcmNode || pcmCtx.state !== 'running') return false;
  pcmNode.port.postMessage({ type: 'beep', at_time: pcmCtx.currentTime + delayMs / 1000 });
  // An interrupted context (phone call, Siri) freezes its clock, which would
  // write the tone late. Drop it instead.
  const ctx = pcmCtx;
  const node = pcmNode;
  ctx.onstatechange = () => {
    if (ctx !== pcmCtx || !_pendingBeeps.some(b => _beepDelayMs(b.atMs) > 0)) return;
    node.port.postMessage({ type: 'cancel_beeps' });
    _cancelSyncBeeps();
    showToast('Audio was interrupted — sync beep skipped on your track');
  };
  recLog('scheduleSyncBeep: beep in %dms', delayMs);
  _showSyncCountdown(delayMs);
  return true;
}

// A rebuilt audio graph (mic switch) starts with no beeps queued.
function _replacePendingBeeps() {
  _pendingBeeps.forEach(b => _placeBeep(b.atMs));
}

function _cancelSyncBeeps() {
  _pendingBeeps.forEach(b => clearTimeout(b.retryTimer));
  _pendingBeeps = [];
  if (!_syncCountdownTimers.length) return; // the overlay may be the start countdown's
  _syncCountdownTimers.forEach(clearTimeout);
  _endSyncCountdown();
}

// 3-2-1-SYNC, timed so SYNC appears as the beep is written.
function _showSyncCountdown(delayMs) {
  const overlay = document.getElementById('countdown-overlay');
  if (!overlay) return;
  const numEl = document.getElementById('countdown-number');
  const labelEl = document.getElementById('countdown-label');
  const button = document.getElementById('btn-sync-beep');
  _syncCountdownTimers.forEach(clearTimeout);
  if (button) button.disabled = true;

  const show = (text) => {
    labelEl.textContent = 'Sync beep';
    numEl.textContent = text;
    numEl.style.animation = 'none';
    void numEl.offsetWidth; // force reflow to restart CSS animation
    numEl.style.animation = '';
    overlay.classList.remove('hidden');
  };
  _syncCountdownTimers = [3, 2, 1, 0]
    .filter(n => delayMs >= n * 1000)
    .map(n => setTimeout(() => show(n || 'SYNC'), delayMs - n * 1000));
  _syncCountdownTimers.push(setTimeout(_endSyncCountdown, delayMs + SYNC_BEEP_TAIL_MS));
}

function _endSyncCountdown() {
  _syncCountdownTimers = [];
  const overlay = document.getElementById('countdown-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  document.getElementById('countdown-label').textContent = 'Recording starts in…';
  const button = document.getElementById('btn-sync-beep');
  if (button) button.disabled = false;
}

// ── Local capture ────────────────────────────────────────────────────────────

function getLocalTrack(kind) {
  const pubs = kind === 'audio'
    ? room.localParticipant.audioTrackPublications
    : room.localParticipant.videoTrackPublications;
  for (const pub of pubs.values()) {
    const wantedSource = kind === 'audio' ? Track.Source.Microphone : Track.Source.Camera;
    if (pub.track && pub.source === wantedSource) return pub.track;
  }
  return null;
}

function getScreenTrack() {
  for (const pub of room.localParticipant.videoTrackPublications.values()) {
    if (pub.track && pub.source === Track.Source.ScreenShare) return pub.track;
  }
  return null;
}

// Wait until our mic/camera tracks are actually published before recording.
// The recording-state poll (pollSessionStatus) starts before room.connect()
// and enableCameraAndMicrophone() finish, so a recording that begins right
// after a participant joins can fire startLocalRecording() while no local
// tracks exist yet — every capture path would then start nothing and the
// participant would produce an empty recording.
async function waitForLocalTracks(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getLocalTrack('audio') || getLocalTrack('video')) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return !!(getLocalTrack('audio') || getLocalTrack('video'));
}

// True if any recorder is actually capturing. The recording-state poll uses
// this to self-heal: if the session says "recording" but nothing is actually
// capturing (a previous start attempt failed), it retries startLocalRecording.
function hasActiveRecorders() {
  return !!(
    pcmCapturing || // pcmNode can exist pre-warmed-but-idle; pcmCapturing is the real "recording" signal
    (audioRecorder && audioRecorder.state !== 'inactive') ||
    (videoRecorder && videoRecorder.state !== 'inactive') ||
    (screenRecorder && screenRecorder.state !== 'inactive')
  );
}

// ── Server clock ─────────────────────────────────────────────────────────────
// Exports line participants up by when each track started. Every browser's wall
// clock is off by its own amount, so starts are stamped in server time instead:
// performance.now() plus an offset measured against /api/upload/time.
const CLOCK_SAMPLES = 5;
let _serverClockOffset = null; // server epoch ms minus performance.now()
// Sync beeps use their own copy, re-measured during the take: performance.now()
// drifts from server time (and may stop during sleep), which over a long take
// would look like audio drift. Track start stamps keep the take-start offset.
const CLOCK_REFRESH_MS = 30 * 1000;
let _beepClockOffset = null;
let _beepClockWall = 0; // Date.now() - performance.now() when last measured
let _clockRefreshTimer = null;

// The sample with the shortest round trip has the least room for error: the
// server read its clock somewhere inside it, assumed here to be the middle.
async function _measureServerClock() {
  let best = null;
  for (let i = 0; i < CLOCK_SAMPLES; i++) {
    try {
      const sent = performance.now();
      const res = await _fetchWithTimeout('/api/upload/time', { cache: 'no-store' }, 5000);
      const body = await res.json();
      const received = performance.now();
      if (!res.ok || !Number.isFinite(body.server_ms)) continue;
      const rtt = received - sent;
      if (!best || rtt < best.rtt) best = { rtt, offset: body.server_ms - (sent + received) / 2 };
    } catch (e) {
      recLog('syncServerClock: sample failed: %s', e);
    }
  }
  if (best) {
    _beepClockOffset = best.offset;
    _beepClockWall = Date.now() - performance.now();
  }
  return best;
}

// A failed sync keeps any earlier offset.
async function syncServerClock() {
  const best = await _measureServerClock();
  if (!best) return;
  _serverClockOffset = best.offset;
  recLog('syncServerClock: rtt=%dms', best.rtt);
}

async function _refreshBeepClock() {
  await _measureServerClock();
}

// True if performance.now() fell behind the wall clock (the machine slept).
function _beepClockPaused() {
  return Math.abs(Date.now() - performance.now() - _beepClockWall) > 500;
}

// Timing metadata for a track whose capture began at perfMs (performance.now()).
function _startTimes(perfMs) {
  const times = { start_time_ms: perfMs };
  if (_serverClockOffset != null && perfMs != null) times.captured_at_ms = Math.round(_serverClockOffset + perfMs);
  return times;
}

async function startLocalRecording() {
  // Don't run two starts at once (data-channel message + poll can both fire),
  // and don't restart if we're already capturing.
  if (recordingStarting || hasActiveRecorders()) return;
  recordingStarting = true;
  recLog('startLocalRecording: begin');
  syncServerClock(); // not awaited: timestamps are only needed once chunks flush
  clearInterval(_clockRefreshTimer);
  _clockRefreshTimer = setInterval(_refreshBeepClock, CLOCK_REFRESH_MS);
  try {
    // Don't start capturing until the local tracks exist, or we'd record
    // nothing. The status poll can fire before LiveKit finishes connecting.
    if (!(await waitForLocalTracks())) {
      recLog('startLocalRecording: no tracks found after timeout');
      showToast('Could not start recording — no microphone or camera');
      return;
    }
    // Recording may have been stopped while we were waiting for tracks.
    if (!isRecording) { recLog('startLocalRecording: aborted — recording stopped while waiting for tracks'); return; }

    // ── Always start a fresh recording epoch ───────────────────────────────
    // A MediaRecorder emits a self-contained WebM stream (its own EBML header
    // + init segment) every time it starts, so a container track can never be
    // "resumed" by continuing chunk indices across a reload — byte-concatenating
    // a second header into the middle of the source file corrupts the stream
    // (EBML header parsing failure / discontinuity). If a previous session was
    // interrupted, the chunks it already uploaded are salvaged independently by
    // the server's orphan recovery (recover_orphaned_chunks) and assembled as
    // their own take, so nothing captured is lost.
    // Date.now() alone can collide on a rapid stop/start within the same
    // millisecond (e.g. a fast retake) and reuse chunk state across takes —
    // append a few random base36 chars so back-to-back starts always get
    // distinct epochs.
    recordingEpoch = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // Marks this epoch as in-flight so a reload/crash before waitForUploads
    // clears it (see upload.js) is detectable by checkInterruptedSession on
    // the next prejoin visit, and so recoverOrphanedChunks has an IndexedDB
    // write-through copy to resend. localStorage, not sessionStorage — the
    // crash/close case this exists for is exactly the case where the tab's
    // own session storage is gone, so the marker needs to outlive the tab.
    try { localStorage.setItem(`podbooth:epoch:${SESSION_ID}:${identity}`, recordingEpoch); } catch (e) {}
    chunkIndex = { audio: 0, video: 0, screen: 0 };
    screenEpoch = null;
    screenGen = 0;
    screenEpochHistory = [];
    pendingFinalizeMeta = {};
    uploadStats = { queued: 0, completed: 0 };
    uploadHasError = false;
    uploadCancelled = false;
    uploadStruggling.clear();
    fsaOpenPromises = {};
    fsaTakeNumberPromise = null;
    _uploadPass = { epoch: null, promise: null };
    _fatalRecordingErrorHandled = false;
    fsaDirHandle = typeof fsaGetDirectory === 'function' ? await fsaGetDirectory() : null;
    if (fsaDirHandle) recLog('startLocalRecording: File System Access folder available — recording locally to disk');
    if (typeof _updateIncrementalCloudToggleVisibility === 'function') _updateIncrementalCloudToggleVisibility();

    if (typeof indexedDB === 'undefined') {
      // Recording is write-through-only now — no in-memory fallback copy of
      // a chunk exists once it's handed to idbPutChunk, so without IndexedDB
      // there's nowhere for captured chunks to go at all.
      console.error('startLocalRecording: IndexedDB unavailable — captured chunks cannot be persisted');
      showToast?.('Recording storage unavailable in this browser — recording may not be saved');
    }

    if (typeof idbCheckQuota === 'function') {
      idbCheckQuota().then(low => {
        if (low) {
          const pct = Math.round((low.usage / low.quota) * 100);
          recLog('startLocalRecording: storage quota critically low (%d%% used)', pct);
          console.warn(`Storage quota critically low (${pct}% used) — recording durability may be affected`);
        }
      });
    }
    if (typeof idbRequestPersistence === 'function') {
      idbRequestPersistence().then(persistent => {
        recLog('startLocalRecording: persistent storage %s', persistent);
        if (persistent === false) {
          console.warn('Persistent storage not granted — the browser may evict recorded chunks if the disk fills up');
        }
      });
    }
    _startQuotaMonitor();

    recLog('startLocalRecording: epoch=%s chunkIndex=%o', recordingEpoch, chunkIndex);

    // ── VIDEO first ── start it before audio so a slow/failed microphone
    // capture can never block video from recording.
    startVideoRecording();

    // ── AUDIO: raw PCM via AudioWorklet (lossless), Opus fallback ──
    try {
      await startPcmCapture();
      audioFormat = 'pcm';
      recLog('startLocalRecording: audio=pcm');
    } catch (e) {
      console.warn('PCM capture unavailable, falling back to Opus:', e);
      audioFormat = 'container';
      startOpusFallback();
      recLog('startLocalRecording: audio=opus-fallback');
    }

    // ── SCREEN: record screen share if it's already active ──
    if (getScreenTrack()) {
      startScreenRecording();
    }
    recLog('startLocalRecording: all recorders started');
  } finally {
    recordingStarting = false;
  }
}

// Recording the raw camera MediaStreamTrack directly is fragile across a
// camera off/on cycle: setCameraEnabled(false) stops the underlying
// MediaStreamTrack in place (same LocalVideoTrack publication, new track
// object on re-enable), and once a track a MediaRecorder is consuming ends,
// Chrome/Firefox don't reliably resume producing frames for that recorder
// even if a fresh live track is spliced into the same MediaStream — the
// recorded output freezes on the last real frame forever. Recording a
// <canvas> we redraw ourselves every animation frame sidesteps this
// entirely: the canvas has no dependency on any particular
// MediaStreamTrack's lifecycle, so captureStream() keeps producing frames
// no matter how many times the camera is toggled mid-recording.
// Frozen-frame detection: a camera that silently stops delivering new frames
// (driver hang, cable issue) still leaves the MediaRecorder "recording" and
// enqueuing chunks — those chunks just all contain the same still image, so
// nothing in the upload/assembly pipeline ever notices. Track the source
// <video> element's currentTime advancing; if it stalls for several seconds
// while the camera is supposed to be on, that's a real freeze, not a
// deliberate camera-off.
const VIDEO_FREEZE_WARN_MS = 5000;
let _lastVideoTime = -1;
let _lastVideoAdvanceAt = Date.now();
let _videoFrozen = false;

function _videoDrawLoop() {
  if (!videoRecorder) { videoDrawRAF = null; return; }
  const tile = document.getElementById(`tile-${identity}`);
  const videoEl = tile ? tile.querySelector('video') : null;
  const cameraOff = !tile || tile.classList.contains('camera-off');
  if (videoEl && videoEl.readyState >= 2 && !cameraOff) {
    videoCanvasCtx.drawImage(videoEl, 0, 0, videoCanvas.width, videoCanvas.height);
    if (videoEl.currentTime !== _lastVideoTime) {
      _lastVideoTime = videoEl.currentTime;
      _lastVideoAdvanceAt = Date.now();
      if (_videoFrozen) { _videoFrozen = false; recLog('_videoDrawLoop: video frame flow resumed'); }
    } else if (!_videoFrozen && Date.now() - _lastVideoAdvanceAt > VIDEO_FREEZE_WARN_MS) {
      _videoFrozen = true;
      recLog('_videoDrawLoop: no new video frame in %dms — camera may be frozen', VIDEO_FREEZE_WARN_MS);
      showToast?.('Camera feed looks frozen — check the connection or try switching cameras');
    }
  } else {
    // Camera off (or not yet ready) — paint a blank frame instead of
    // leaving whatever pixels were drawn last, so recording matches what
    // the live preview shows (avatar cover) rather than freezing.
    videoCanvasCtx.fillStyle = '#000';
    videoCanvasCtx.fillRect(0, 0, videoCanvas.width, videoCanvas.height);
    _lastVideoAdvanceAt = Date.now(); // camera-off isn't a freeze — don't warn once it's back on
    _videoFrozen = false;
  }
  videoDrawRAF = requestAnimationFrame(_videoDrawLoop);
}

function startVideoRecording() {
  const camTrack = getLocalTrack('video');
  if (!camTrack) return;
  // NOTE: mp4 is deliberately not offered here. Chrome's fragmented-mp4
  // MediaRecorder output cannot be safely byte-concatenated across chunks
  // (trex/track-id mismatches, missing moov) the way webm/matroska clusters
  // can — see the assembly design note at the top of upload.py. ffmpeg
  // transcodes webm to mp4 at assembly time anyway.
  //
  // h264 is deliberately NOT tried first: LiveKit is already running a
  // hardware H.264 encode session on this same camera track to publish over
  // WebRTC, and most GPUs only support one concurrent hardware H.264 encode
  // session. Starting a second one via MediaRecorder gets silently evicted a
  // few seconds in on affected hardware (recording stops after ~2s with no
  // error surfaced, since MediaRecorder had no onerror handler — see below).
  // vp9/vp8 are software-encoded and don't contend with LiveKit's encoder.
  const candidates = [
    ['video/webm;codecs=vp9,opus', 'webm'],
    ['video/webm;codecs=vp8,opus', 'webm'],
    ['video/webm;codecs=h264,opus', 'webm'],
    ['video/webm', 'webm'],
  ];
  const found = candidates.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  if (!found) {
    showToast('Video recording not supported in this browser');
    return;
  }
  const [mime, ext] = found;
  videoExt = ext;

  const settings = camTrack.mediaStreamTrack.getSettings?.() || {};
  videoCanvas = document.createElement('canvas');
  videoCanvas.width = settings.width || 1280;
  videoCanvas.height = settings.height || 720;
  videoCanvasCtx = videoCanvas.getContext('2d', { alpha: false });
  videoDrawRAF = requestAnimationFrame(_videoDrawLoop);
  videoCanvasTrack = videoCanvas.captureStream(30).getVideoTracks()[0];

  // Include the live mic track so the browser muxes A/V with shared hardware
  // timestamps — this eliminates clock-rate drift between audio and video.
  // We still record raw PCM separately for full-quality audio; the embedded
  // audio track here is only a sync reference and can be discarded in post.
  const micTrack = getLocalTrack('audio');
  const streamTracks = [videoCanvasTrack];
  if (micTrack) streamTracks.push(micTrack.mediaStreamTrack);
  const hasAudioSync = streamTracks.length > 1;

  const camStream = new MediaStream(streamTracks);
  videoRecorder = new MediaRecorder(camStream, {
    mimeType: mime,
    videoBitsPerSecond: 12_000_000,
  });
  videoRecorder.ondataavailable = e => {
    if (e.data && e.data.size > 0) {
      const idx = chunkIndex.video;
      recLog('video ondataavailable: chunk=%d size=%d bytes', idx, e.data.size);
      // start_time_ms travels on every chunk (not just the onstop finalize
      // payload) so a crash-recovery pass, which never sees onstop's
      // pendingFinalizeMeta, can still recover A/V offset alignment from
      // whatever chunk survives in IndexedDB.
      enqueueChunk(e.data, 'video', videoExt, _startTimes(videoStartTime));
    } else {
      recLog('video ondataavailable: empty chunk (skipped)');
    }
  };
  videoRecorder.onerror = e => {
    recLog('video recorder error: %s', e.error?.message || e.error || e);
    console.error('Video MediaRecorder error:', e.error || e);
  };
  videoRecorder.onstop = () => {
    recLog('video onstop: finalizing, startTime=%s hasAudioSync=%s', videoStartTime, hasAudioSync);
    if (videoDrawRAF) { cancelAnimationFrame(videoDrawRAF); videoDrawRAF = null; }
    videoCanvasTrack?.stop();
    videoCanvasTrack = null;
    videoCanvas = null;
    videoCanvasCtx = null;
    finalizeTrack('video', {
      format: 'container',
      ..._startTimes(videoStartTime),
      has_audio_sync: hasAudioSync,
      expected_duration_s: (performance.now() - videoStartTime) / 1000,
    });
  };
  recLog('video recorder started: mime=%s', mime);
  // Record the actual capture-start instant here, not in ondataavailable —
  // that callback only fires after the first 5s timeslice flushes, which
  // would make video appear to start ~5s later than audio and cause
  // _try_merge_av (server side) to trim real audio content off the front.
  videoStartTime = performance.now();
  videoRecorder.start(5000);
}

// Tear down our own screen share. Safe to call more than once (idempotent):
// runs both when we stop via the screen button AND when the browser's native
// "Stop sharing" bar ends the track (which fires LocalTrackUnpublished but
// never our button handler) — otherwise the tile would freeze and linger.
function cleanupLocalScreen() {
  removeTile(`tile-${identity}-screen`);
  layoutTiles();
  btnScreen?.classList.remove('active');
  if (screenRecorder) {
    if (screenRecorder.state !== 'inactive') {
      screenRecorder.stop(); // onstop → finalizeTrack('screen')
    } else {
      // Recorder was already stopped (browser ended the track before we got here);
      // onstop will never fire, so finalize manually to avoid losing the chunks.
      finalizeTrack('screen', {
        format: 'container',
        ..._startTimes(screenStartTime),
        expected_duration_s: screenStartTime != null ? (performance.now() - screenStartTime) / 1000 : undefined,
      }, screenEpoch || recordingEpoch);
    }
  }
  screenRecorder = null;
}

function startScreenRecording() {
  const screenTrack = getScreenTrack();
  if (!screenTrack) return;

  // A restart within the same recording (screen share stopped, then started
  // again) gets a fresh epoch and chunk-index namespace — see the comment on
  // screenEpoch's declaration for why. The first segment keeps using the
  // recording's own epoch so a recording with no restart is byte-for-byte
  // unchanged from before this existed.
  if (screenEpochHistory.length > 0) {
    screenGen++;
    screenEpoch = recordingEpoch + '-s' + screenGen;
    chunkIndex.screen = 0;
  } else {
    screenEpoch = recordingEpoch;
  }
  screenEpochHistory.push(screenEpoch);

  // See note in startVideoRecording: mp4 chunks can't be safely concatenated.
  const candidates = [
    ['video/webm;codecs=h264', 'webm'],
    ['video/webm;codecs=vp9', 'webm'],
    ['video/webm;codecs=vp8', 'webm'],
    ['video/webm', 'webm'],
  ];
  const found = candidates.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  if (!found) {
    showToast('Screen recording not supported in this browser');
    return;
  }
  const [mime, ext] = found;
  screenExt = ext;
  const screenStream = new MediaStream([screenTrack.mediaStreamTrack]);
  screenRecorder = new MediaRecorder(screenStream, {
    mimeType: mime,
    videoBitsPerSecond: 8_000_000,
  });
  screenRecorder.ondataavailable = e => {
    if (e.data && e.data.size > 0) {
      recLog('screen ondataavailable: chunk=%d size=%d bytes epoch=%s', chunkIndex.screen, e.data.size, screenEpoch);
      enqueueChunk(e.data, 'screen', screenExt, _startTimes(screenStartTime), screenEpoch);
    } else {
      recLog('screen ondataavailable: empty chunk (skipped)');
    }
  };
  screenRecorder.onerror = e => {
    recLog('screen recorder error: %s', e.error?.message || e.error || e);
    console.error('Screen MediaRecorder error:', e.error || e);
  };
  screenRecorder.onstop = () => {
    finalizeTrack('screen', {
      format: 'container',
      ..._startTimes(screenStartTime),
      expected_duration_s: (performance.now() - screenStartTime) / 1000,
    }, screenEpoch);
  };
  screenStartTime = performance.now();
  screenRecorder.start(5000);
}

// Route the worklet's (silent) output through an explicit zero-gain node
// rather than straight to destination. The worklet never writes to its
// output buffer so this is silence either way, but Firefox has reportedly
// been more reliable about continuing to schedule a worklet when its output
// actually reaches a rendering destination through a "real" node, vs. a
// node that processes audio but never produces non-zero samples.
function _connectPcmKeepAlive(node, ctx) {
  const gain = ctx.createGain();
  gain.gain.value = 0;
  node.connect(gain);
  gain.connect(ctx.destination);
}

// Shared message handler for the PCM worklet port — used by both the
// pre-built graph (prewarmPcmGraph) and the fallback build-fresh path in
// startPcmCapture. Buffering is gated on pcmCapturing so the pre-built graph
// can sit connected and "warming up" on Firefox without accumulating audio
// before a recording has actually been requested.
function _onPcmMessage(e) {
  const channels = e.data;
  if (e.data?.type === 'drained') return; // handled by drain handshake
  if (!pcmCapturing) return;
  if (!channels || !channels.length) return;
  pcmChannels = 2; // always stereo; interleave duplicates mono source if needed
  // Found it: muting goes through room.localParticipant.setMicrophoneEnabled(),
  // which disables the underlying MediaStreamTrack. Chrome keeps delivering
  // silent (zeroed) frames from a disabled track, so the timeline stays
  // correct; Firefox stops delivering ANY frames at all, so every muted
  // second was silently missing from the recording — that's the actual
  // truncation bug, not a worklet-scheduling or warm-up issue. Our PCM tap
  // now runs off an independent clone() that's never disabled (see
  // _clonePcmInputStream), so frames keep arriving in every browser
  // regardless of mute state; we silence them ourselves here so muted
  // periods are real silence (not real audio, not a gap) consistently
  // across browsers instead of depending on browser-specific behavior.
  pcmBuffers.push(micMuted ? channels.map(ch => _silenceExceptBeep(ch, channels.beeps)) : channels);
  pcmFrames += channels[0].length;
  if (pcmFrames >= pcmCtx.sampleRate * 5) {
    flushPcm(false);
  }
}

function _silenceExceptBeep(samples, beeps) {
  const out = new Float32Array(samples.length);
  for (const [from, to] of beeps || []) out.set(samples.subarray(from, to), from);
  return out;
}

// Clone the mic track for our own PCM tap instead of sharing LiveKit's
// published track directly. clone() reuses the same underlying capture
// session (no second device open, so no echo-cancellation contention like
// the independent-getUserMedia attempt had) but gives us a track with its
// own independent `enabled` flag — muting the original (via
// setMicrophoneEnabled) leaves our clone untouched, so it keeps delivering
// real frames continuously. We silence them ourselves in _onPcmMessage
// while micMuted is true.
function _clonePcmInputStream(micTrack) {
  pcmCloneTrack = micTrack.mediaStreamTrack.clone();
  return new MediaStream([pcmCloneTrack]);
}

// Build the PCM source→worklet graph ahead of time (called from init() once
// the local mic track exists) so it's already flowing real audio by the time
// a recording starts.
async function prewarmPcmGraph() {
  if (!('AudioWorkletNode' in window)) return;
  if (!_warmCtx || !_warmModuleReady) return;
  const micTrack = getLocalTrack('audio');
  if (!micTrack) return;

  try {
    const ctx = _warmCtx;
    await _warmModuleReady;
    _warmCtx = null;
    _warmModuleReady = null;

    pcmCtx = ctx;
    pcmStream = _clonePcmInputStream(micTrack);
    pcmSource = pcmCtx.createMediaStreamSource(pcmStream);
    pcmNode = new AudioWorkletNode(pcmCtx, 'pcm-capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    pcmNode.port.onmessage = _onPcmMessage;
    pcmSource.connect(pcmNode);
    _connectPcmKeepAlive(pcmNode, pcmCtx);
    recLog('prewarmPcmGraph: PCM graph pre-built, ctx.state=%s', pcmCtx.state);
  } catch (e) {
    recLog('prewarmPcmGraph: failed: %s', e);
    try { pcmCtx?.close(); } catch (_e) {}
    pcmCloneTrack?.stop();
    pcmCtx = pcmNode = pcmSource = pcmStream = pcmCloneTrack = null;
  }
}

async function startPcmCapture() {
  if (!('AudioWorkletNode' in window)) throw new Error('AudioWorklet not supported');

  // Common case: prewarmPcmGraph() already built the graph in the background
  // after enableCameraAndMicrophone(), giving Firefox's
  // MediaStreamAudioSourceNode time to start flowing real audio before
  // recording starts. Just reset the counters and flip the capture flag.
  if (pcmCtx && pcmNode && pcmSource) {
    recLog('startPcmCapture: using pre-built graph (ctx.state=%s)', pcmCtx.state);
    if (pcmCtx.state !== 'running') {
      recLog('startPcmCapture: ctx.state=%s — resuming', pcmCtx.state);
      try { await pcmCtx.resume(); } catch (e) { recLog('startPcmCapture: resume() threw: %s', e); }
    }
    pcmBuffers = [];
    pcmFrames = 0;
    pcmFramesWritten = 0;
    // Capture the start instant at the moment we begin keeping frames, the
    // same reference point videoStartTime uses (its .start() call). Measuring
    // audio from the first delivered frame instead would add encoder/worklet
    // warmup jitter and bias the A/V merge offset. (restartPcmCapture restores
    // the original value afterward so a mid-recording restart keeps its offset.)
    audioStartTime = performance.now();
    pcmCapturing = true;
    recLog('PCM capture started (pre-built graph): sampleRate=%d', pcmCtx.sampleRate);
    return;
  }

  // Fallback: prewarm didn't run (e.g. AudioWorklet unsupported at init time)
  // or this is a restart after a mic-device switch — build everything fresh.
  const micTrack = getLocalTrack('audio');
  if (!micTrack) throw new Error('No local microphone track');

  pcmStream = _clonePcmInputStream(micTrack);

  // Reuse the pre-warmed context if available (addModule already ran at init
  // time); otherwise create fresh and pay the compile cost now.
  if (_warmCtx && _warmModuleReady) {
    pcmCtx = _warmCtx;
    const ready = _warmModuleReady;
    _warmCtx = null;
    _warmModuleReady = null;
    recLog('startPcmCapture: using pre-warmed ctx (state=%s)', pcmCtx.state);
    await ready;
  } else {
    recLog('startPcmCapture: no pre-warm, calling addModule now');
    pcmCtx = new AudioContext({ sampleRate: 48000 });
    await pcmCtx.audioWorklet.addModule(`/static/js/pcm-worklet.js?v=${ASSET_V}`);
  }

  // Resume if the context started suspended (can happen when triggered without
  // a direct user gesture, e.g. status-poll path for a late joiner).
  if (pcmCtx.state !== 'running') {
    recLog('startPcmCapture: ctx.state=%s — resuming', pcmCtx.state);
    try { await pcmCtx.resume(); } catch (e) { recLog('startPcmCapture: resume() threw: %s', e); }
  }
  recLog('startPcmCapture: ready, ctx.state=%s', pcmCtx.state);

  pcmSource = pcmCtx.createMediaStreamSource(pcmStream);
  pcmNode = new AudioWorkletNode(pcmCtx, 'pcm-capture', {
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });

  pcmBuffers = [];
  pcmFrames = 0;
  pcmFramesWritten = 0;
  audioStartTime = performance.now(); // see note in the pre-built branch above
  pcmCapturing = true;

  pcmNode.port.onmessage = _onPcmMessage;
  recLog('PCM capture started: sampleRate=%d', pcmCtx.sampleRate);

  pcmSource.connect(pcmNode);
  _connectPcmKeepAlive(pcmNode, pcmCtx);
}

function flushPcm(isLast) {
  if (pcmFrames > 0) {
    const frames = pcmFrames;
    const ch = pcmChannels;
    // Snapshot the chunk's frame offset before clearing state so the server
    // can reconstruct the exact position of each chunk in the audio timeline
    // and detect clock-rate drift by comparing cumulative frame counts to
    // wall-clock timestamps.
    const chunkOffsetS = pcmFramesWritten / (pcmCtx?.sampleRate ?? 48000);
    const durationS = frames / (pcmCtx?.sampleRate ?? 48000);
    const interleaved = new Float32Array(frames * ch);
    let offset = 0;
    for (const block of pcmBuffers) {
      const len = block[0].length;
      for (let i = 0; i < len; i++) {
        for (let c = 0; c < ch; c++) {
          interleaved[(offset + i) * ch + c] = block[Math.min(c, block.length - 1)][i];
        }
      }
      offset += len;
    }
    pcmBuffers = [];
    pcmFrames = 0;
    pcmFramesWritten += frames;
    const audioIdx = chunkIndex.audio;
    recLog('flushPcm: chunk=%d offsetS=%.2f durationS=%.2f isLast=%s', audioIdx, chunkOffsetS, durationS, isLast);
    enqueueChunk(new Blob([interleaved.buffer]), 'audio', 'raw', { chunk_offset_s: chunkOffsetS, ..._startTimes(audioStartTime) });
  } else if (isLast) {
    recLog('flushPcm(last): pcmFrames=0, nothing to flush');
  }

  if (isLast) {
    const totalS = pcmFramesWritten / (pcmCtx?.sampleRate ?? 48000);
    recLog('flushPcm: finalizing audio, totalDurationS=%.2f', totalS);
    finalizeTrack('audio', {
      format: 'pcm',
      sample_rate: pcmCtx ? pcmCtx.sampleRate : 48000,
      channels: pcmChannels,
      ..._startTimes(audioStartTime),
      expected_duration_s: totalS,
    });
  }
}

function startOpusFallback() {
  const micTrack = getLocalTrack('audio');
  if (!micTrack) return;

  const candidates = [
    ['audio/webm;codecs=opus', 'webm'],
    ['audio/mp4', 'mp4'],   // Safari
  ];
  const found = candidates.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  if (!found) {
    showToast('Audio recording not supported in this browser');
    return;
  }
  const [mime, ext] = found;
  // Upmix to stereo via Web Audio so mono devices still record as 2-channel
  opusCtx = new AudioContext({ sampleRate: 48000 });
  const monoStream = new MediaStream([micTrack.mediaStreamTrack]);
  opusSource = opusCtx.createMediaStreamSource(monoStream);
  opusDest = opusCtx.createMediaStreamDestination();
  opusDest.channelCount = 2;
  opusSource.connect(opusDest);
  audioRecorder = new MediaRecorder(opusDest.stream, {
    mimeType: mime,
    audioBitsPerSecond: 320000,
  });
  audioRecorder.ondataavailable = e => {
    if (e.data && e.data.size > 0) {
      enqueueChunk(e.data, 'audio', ext, _startTimes(audioStartTime));
    }
  };
  audioRecorder.onerror = e => {
    recLog('audio recorder error: %s', e.error?.message || e.error || e);
    console.error('Audio MediaRecorder error:', e.error || e);
  };
  audioRecorder.onstop = () => {
    finalizeTrack('audio', {
      format: 'container',
      ..._startTimes(audioStartTime),
      expected_duration_s: (performance.now() - audioStartTime) / 1000,
    });
  };
  // Same reasoning as videoStartTime: capture at .start() time, not the
  // delayed first ondataavailable, so the server-side offset vs. video is accurate.
  audioStartTime = performance.now();
  audioRecorder.start(5000);
}

// Mirrors restartPcmCapture's job for the Opus/MediaRecorder fallback path
// (browsers without AudioWorklet support, or wherever startPcmCapture()
// failed at record-start). switchActiveDevice() stops the old
// MediaStreamTrack and swaps in a new one, but startOpusFallback's audio
// graph was built from a specific track reference captured at start —
// without this, the graph keeps pointing at that now-stopped track and the
// recording silently goes dead for the rest of the take. Unlike the PCM
// path, there's no need to touch the MediaRecorder itself: it's consuming
// opusDest's stable output stream, so only the upstream source needs to be
// re-pointed at the new device.
function restartOpusCapture() {
  if (!audioRecorder || !opusCtx || !opusDest) return;
  const micTrack = getLocalTrack('audio');
  if (!micTrack) return;
  try {
    opusSource?.disconnect();
    const monoStream = new MediaStream([micTrack.mediaStreamTrack]);
    opusSource = opusCtx.createMediaStreamSource(monoStream);
    opusSource.connect(opusDest);
    recLog('restartOpusCapture: reconnected opus fallback audio graph to new device');
  } catch (e) {
    console.warn('Could not restart Opus fallback after mic switch:', e);
  }
}

// Callers can overlap (STOP, then End Session); they share one pass, so none of
// them starts uploading before the recorders' last chunks are in.
let _localStop = null;
function stopLocalRecording() {
  _localStop ??= _stopLocalCapture().finally(() => { _localStop = null; });
  return _localStop;
}

async function _stopLocalCapture() {
  micMuted = false;
  clearInterval(_clockRefreshTimer);
  _cancelSyncBeeps();
  recLog('stopLocalRecording: begin');
  _stopQuotaMonitor();

  // For each MediaRecorder, wrap its onstop so we get an explicit signal that
  // the final ondataavailable (and thus the finalize enqueue) has completed.
  // Without this we're racing against the 100ms delay in waitForUploads, which
  // is fragile when the browser is under load (e.g. two browsers on one machine).
  //
  // Safari has historically been inconsistent about whether the final
  // ondataavailable fires strictly before onstop (the spec order every other
  // browser follows) or can land just after it. If onstop resolves this
  // promise and the caller immediately treats the track as flushed, a
  // late-arriving final chunk on Safari would be enqueued after finalize
  // already went out, silently truncating the recording. Give any in-flight
  // final chunk a short grace window to land before resolving.
  const STOP_GRACE_MS = 300;
  function stoppedPromise(rec, label) {
    return new Promise(resolve => {
      const prev = rec.onstop;
      rec.onstop = e => {
        prev?.call(rec, e);
        recLog('stopLocalRecording: %s onstop fired, waiting %dms grace for a late final chunk', label, STOP_GRACE_MS);
        setTimeout(() => { recLog('stopLocalRecording: %s onstop resolved', label); resolve(); }, STOP_GRACE_MS);
      };
    });
  }

  const stopPromises = [];

  // Video
  if (videoRecorder && videoRecorder.state !== 'inactive') {
    recLog('stopLocalRecording: stopping video recorder (state=%s)', videoRecorder.state);
    stopPromises.push(stoppedPromise(videoRecorder, 'video'));
    videoRecorder.stop();
  } else {
    recLog('stopLocalRecording: video recorder not active (videoRecorder=%s)', videoRecorder ? videoRecorder.state : 'null');
  }
  videoRecorder = null;

  // Screen share
  if (screenRecorder && screenRecorder.state !== 'inactive') {
    recLog('stopLocalRecording: stopping screen recorder');
    stopPromises.push(stoppedPromise(screenRecorder, 'screen'));
    screenRecorder.stop();
  }
  screenRecorder = null;

  // Opus fallback
  if (audioRecorder && audioRecorder.state !== 'inactive') {
    recLog('stopLocalRecording: stopping opus recorder');
    stopPromises.push(stoppedPromise(audioRecorder, 'opus'));
    audioRecorder.stop();
  }
  audioRecorder = null;
  opusCtx?.close();
  opusCtx = null;

  // PCM audio — stop the source so no new audio enters the worklet, then
  // synchronize with it via a drain handshake before flushing. The worklet
  // echoes "drained" only after posting all prior audio-frame messages, so
  // by the time the promise resolves pcmBuffers is complete. We flush first,
  // then null the handler, so any stray frames that squeezed in before the
  // echo still land in pcmBuffers rather than being discarded.
  if (pcmNode) {
    recLog('stopLocalRecording: PCM drain start (pcmFrames=%d pcmFramesWritten=%d)', pcmFrames, pcmFramesWritten);
    try { pcmSource.disconnect(); } catch (e) {}
    const drainAck = new Promise(resolve => {
      const prev = pcmNode.port.onmessage;
      pcmNode.port.onmessage = e => {
        if (e.data?.type === 'drained') { recLog('stopLocalRecording: worklet drain ack received'); resolve(); return; }
        if (prev) prev(e);
      };
      pcmNode.port.postMessage({ type: 'drain' });
    });
    const drained = await Promise.race([drainAck, new Promise(r => setTimeout(r, 3000, 'timeout'))]);
    if (drained === 'timeout') {
      recLog('stopLocalRecording: PCM drain timed out — flushing what we have, some trailing audio may be lost');
      console.warn('Recording stop: PCM drain timed out — the tail of the audio track may be truncated');
    }
    flushPcm(true);
    pcmNode.port.onmessage = null;
    try { pcmNode.disconnect(); } catch (e) {}
    pcmCtx?.close();
    pcmCloneTrack?.stop();
    pcmCtx = pcmNode = pcmSource = pcmStream = pcmCloneTrack = null;
    pcmCapturing = false;
  } else {
    recLog('stopLocalRecording: no PCM node (audioFormat=%s)', audioFormat);
  }

  // Wait for all MediaRecorder onstop events. By the time each onstop fires,
  // the final ondataavailable chunk is already in the upload queue and
  // finalizeTrack has been called, so the queue is fully populated before
  // waitForUploads sees it.
  recLog('stopLocalRecording: waiting for %d recorder onstop(s)', stopPromises.length);
  const result = await Promise.race([
    Promise.all(stopPromises).then(() => 'ok'),
    new Promise(r => setTimeout(r, 15000, 'timeout')),
  ]);
  if (result === 'timeout') {
    recLog('stopLocalRecording: timed out waiting for onstop — some final chunks may be missing from the upload');
    console.error('Recording stop timed out — the last few seconds of this recording may not have been saved');
    showToast?.('Recording may be missing its final seconds — check the upload before trusting the file');
  }
  recLog('stopLocalRecording: done');
}

async function restartPcmCapture() {
  pcmNode.port.onmessage = null;
  try { pcmSource.disconnect(); pcmNode.disconnect(); } catch (e) {}
  if (pcmFrames > 0) flushPcm(false); // upload buffered audio without finalizing
  // This is a mid-recording restart, not a fresh recording. startPcmCapture()
  // resets the running timeline (pcmFramesWritten → 0, audioStartTime → now)
  // as if starting over; preserve the real values so post-switch chunks keep
  // landing at their true position in the audio timeline (not back at t=0) and
  // the A/V offset stays anchored to the original capture start.
  const savedFramesWritten = pcmFramesWritten;
  const savedAudioStart = audioStartTime;
  pcmCtx?.close();
  pcmCloneTrack?.stop();
  pcmCtx = pcmNode = pcmSource = pcmStream = pcmCloneTrack = null;
  pcmCapturing = false;
  // Rebuilding the AudioContext/worklet below takes real wall-clock time
  // (addModule, node setup) during which no audio frames are captured. If we
  // don't account for that gap, every frame captured after the restart is
  // shifted earlier than it really occurred, and the recording drifts out of
  // sync with video from this point on. Measure the gap and pad it with
  // silence so the frame count stays wall-clock-accurate.
  const gapStart = performance.now();
  try {
    await startPcmCapture();
    pcmFramesWritten = savedFramesWritten;
    audioStartTime = savedAudioStart;
    const gapMs = performance.now() - gapStart;
    const channels = pcmChannels || 2;
    const silenceFrames = Math.round((gapMs / 1000) * pcmCtx.sampleRate);
    if (silenceFrames > 0) {
      const silenceBlock = Array.from({ length: channels }, () => new Float32Array(silenceFrames));
      // Safe to mutate here, ahead of any queued worklet messages: this runs
      // synchronously right after startPcmCapture() resolves, before the
      // event loop can deliver the next port.onmessage.
      pcmBuffers.unshift(silenceBlock);
      pcmFrames += silenceFrames;
      recLog('restartPcmCapture: padded %dms gap (%d silence frames)', gapMs, silenceFrames);
    }
    _replacePendingBeeps();
  } catch (e) {
    // Falling back to startOpusFallback() here used to keep writing .webm
    // chunks into the same chunkIndex.audio/epoch that already holds .raw
    // PCM chunks from before the restart. The server assembles a track by
    // byte-concatenating all its chunks regardless of extension and picks
    // the container format from chunk 0 alone (see assemble_track in
    // upload.py), so mixing formats mid-track corrupts the whole take
    // instead of just losing the tail — treat this as fatal for the audio
    // track instead of silently producing bad data.
    console.error('Could not restart PCM after mic switch — audio track is unrecoverable:', e);
    await handleFatalRecordingError('audio', e);
  }
}

// ── Recording status popover ─────────────────────────────────────────────────

let recStatusInterval = null;
let recStatusBroadcastTimer = null;

function startRecStatusBroadcast() {
  if (recStatusBroadcastTimer) return;
  function doBroadcast() {
    const backlog = Math.max(0, uploadStats.queued - uploadStats.completed);
    broadcastData({
      type: 'rec_status',
      identity,
      displayName,
      audioOk: !!(pcmCapturing || (audioRecorder && audioRecorder.state === 'recording')),
      videoOk: !videoRecorder || videoRecorder.state === 'recording',
      screenOk: !screenRecorder || screenRecorder.state === 'recording',
      uploadBacklog: backlog,
      uploadError: uploadHasError,
    });
  }
  doBroadcast();
  recStatusBroadcastTimer = setInterval(doBroadcast, 4000);
}

function stopRecStatusBroadcast() {
  clearInterval(recStatusBroadcastTimer);
  recStatusBroadcastTimer = null;
}

function setRecStatus(key, state) {
  const row = document.getElementById(`rstatus-${key}`);
  if (!row) return;
  row.dataset.state = state;
  const icon = row.querySelector('.rstatus-icon');
  if (icon) icon.textContent = state === 'ok' ? '✓' : state === 'warn' ? '⚠' : state === 'error' ? '✗' : '—';
}

function updateRecStatus() {
  const audioRunning = audioRecorder?.state === 'recording' || pcmCapturing;
  setRecStatus('audio', !audioRunning ? (isRecording ? 'error' : 'idle') : 'ok');
  setRecStatus('video', !videoRecorder ? 'idle' : videoRecorder.state !== 'recording' ? 'warn' : _videoFrozen ? 'warn' : 'ok');
  const uploadBacklog = uploadStats.queued - uploadStats.completed;
  setRecStatus('upload', uploadHasError ? 'error' : uploadBacklog > 10 ? 'warn' : 'ok');
  setRecStatus('livekit', room?.state === 'connected' ? 'ok' : 'error');
}

function startRecStatus() {
  updateRecStatus();
  recStatusInterval = setInterval(updateRecStatus, 1500);
  startRecStatusBroadcast();
}

function stopRecStatus() {
  clearInterval(recStatusInterval);
  recStatusInterval = null;
  ['audio', 'video', 'upload', 'livekit'].forEach(k => setRecStatus(k, 'idle'));
  stopRecStatusBroadcast();
}

// ── Topic markers ─────────────────────────────────────────────────────────────

async function createMarkerWithLabel(label) {
  const elapsedMs = recordingStartTime
    ? (Date.now() - recordingStartTime + cumulativeElapsedMs)
    : cumulativeElapsedMs;
  try {
    const r = await fetch(`/api/session/${SESSION_ID}/marker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host_token: HOST_TOKEN,
        identity: typeof identity !== 'undefined' ? identity : '',
        label,
        recording_time_s: Math.floor(elapsedMs / 1000),
      }),
    });
    if (r.ok) {
      showToast(label ? `Marker: "${label}"` : 'Marker saved');
      await broadcastData({ type: 'marker', label, recording_time_s: Math.floor(elapsedMs / 1000) });
    }
  } catch (e) {}
}

async function createMarker() {
  const label = (topicInput?.value || '').trim();
  const elapsedMs = recordingStartTime
    ? (Date.now() - recordingStartTime + cumulativeElapsedMs)
    : cumulativeElapsedMs;

  try {
    const r = await fetch(`/api/session/${SESSION_ID}/marker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host_token: HOST_TOKEN,
        identity: typeof identity !== 'undefined' ? identity : '',
        label,
        recording_time_s: Math.floor(elapsedMs / 1000),
      }),
    });
    if (r.ok) {
      if (topicInput) topicInput.value = '';
      const topicPopover = document.getElementById('topic-popover');
      topicPopover?.classList.remove('open');
      document.getElementById('btn-new-topic')?.classList.remove('active');
      showToast(label ? `Topic marked: "${label}"` : 'Topic marker saved');
      await broadcastData({ type: 'marker', label, recording_time_s: Math.floor(elapsedMs / 1000) });
    } else {
      showToast('Failed to save marker');
    }
  } catch (e) {
    showToast('Failed to save marker');
  }
}
