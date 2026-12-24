/**
 * studio.js — Main recording studio (orchestration core)
 *
 * Loads after recording.js, upload.js, chat.js, and ui.js, which contain
 * the implementation of all feature areas. This file holds shared state,
 * DOM refs, room initialisation, LiveKit event wiring, and top-level helpers.
 *
 *  - LiveKit room connection + video grid (camera & screen share tiles)
 *  - Local recording:
 *      audio → AudioWorklet raw PCM (lossless), Opus MediaRecorder fallback
 *      video → MediaRecorder with browser-appropriate MIME fallback chain
 *  - Serialized chunked upload queues with retry; finalize after queue drains
 *  - Recording-state sync for late joiners (status check on join + polling)
 *  - Host-drop detection via token metadata → guests stop recording
 */

const { Room, RoomEvent, Track, ConnectionQuality, VideoPresets } = LivekitClient;

// ── State ────────────────────────────────────────────────────────────────────

let room = null;
let displayName = '';
let identity = '';

let isRecording = false;
let recordingStartTime = null;
let cumulativeElapsedMs = 0;
let recTimerInterval = null;

let videoRecorder = null;
let videoExt = 'webm';
let videoCanvas = null;
let videoCanvasCtx = null;
let videoCanvasTrack = null;
let videoDrawRAF = null;

let screenRecorder = null;
let screenExt = 'webm';
// A screen share stopped and restarted mid-recording gets its own epoch (see
// startScreenRecording) rather than continuing the same one — each
// MediaRecorder instance emits its own self-contained WebM with its own EBML
// header, and byte-concatenating two of them into one assembled file corrupts
// ffmpeg's parse partway through. screenEpoch is the epoch the *current*
// screen segment's chunks are tagged with; screenEpochHistory accumulates
// every epoch used this recording so the upload pass can find all of them.
let screenEpoch = null;
let screenGen = 0;
let screenEpochHistory = [];

let pcmCtx = null;
let pcmNode = null;
let pcmSource = null;
let pcmStream = null;
let pcmCloneTrack = null;
let pcmBuffers = [];
let pcmFrames = 0;
let pcmFramesWritten = 0;
let pcmChannels = 2;
let pcmCapturing = false;
let opusCtx = null;
let opusSource = null;
let opusDest = null;
let audioFormat = 'pcm';
let audioRecorder = null;
let micMuted = false;

let downmixCtx = null;
let downmixAnalyser = null;
let downmixAnalyserBuf = null;

// Explicitly sums the published mic track's channels down to mono instead of
// relying on the browser's implicit channelCount downmix, which is
// implementation-defined and was observed to alias to a single fixed
// channel rather than sum both — silent on hardware where only the other
// channel carries signal. Summing (not averaging) also avoids halving the
// level of hardware that only has one live channel.
async function applyMonoDownmix() {
  const pub = room?.localParticipant?.getTrackPublication(Track.Source.Microphone);
  const track = pub?.track;
  if (!track?.mediaStreamTrack) return;
  try {
    downmixCtx?.close();
    downmixAnalyser = null;
    downmixCtx = new AudioContext();
    // A mic switch calls this several `await`s deep in a click handler
    // (after `await room.switchActiveDevice(...)`), which can be far enough
    // from the original gesture that the browser starts this context
    // suspended — same reasoning as pcmCtx/opusCtx elsewhere in this file.
    // Left unresumed, the downmix graph never produces audio: its dest
    // track (what the PCM tap clones for local recording — see
    // restartPcmCapture) delivers silence for the rest of the take even
    // though everything downstream keeps running and looks healthy.
    if (downmixCtx.state !== 'running') {
      try { await downmixCtx.resume(); } catch (e) {}
    }
    const source = downmixCtx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    const splitter = downmixCtx.createChannelSplitter(2);
    const dest = downmixCtx.createMediaStreamDestination();
    dest.channelCount = 1;
    source.connect(splitter);
    splitter.connect(dest, 0, 0);
    splitter.connect(dest, 1, 0);

    // LiveKit's LocalParticipant.audioLevel isn't guaranteed to re-target
    // itself onto the track we just swapped in via replaceTrack(), so the
    // on-screen waveform meter can keep reading stale pre-downmix levels.
    // Tap our own analyser straight off the post-downmix signal so the
    // meter always reflects what's actually being published.
    downmixAnalyser = downmixCtx.createAnalyser();
    downmixAnalyser.fftSize = 256;
    downmixAnalyserBuf = new Float32Array(downmixAnalyser.fftSize);
    splitter.connect(downmixAnalyser, 0);
    splitter.connect(downmixAnalyser, 1);

    await track.replaceTrack(dest.stream.getAudioTracks()[0]);
  } catch (e) {
    console.warn('Mono downmix failed, publishing raw capture:', e);
  }
}

function getLocalMicLevel() {
  if (!downmixAnalyser) return null;
  downmixAnalyser.getFloatTimeDomainData(downmixAnalyserBuf);
  let peak = 0;
  for (let i = 0; i < downmixAnalyserBuf.length; i++) {
    const v = Math.abs(downmixAnalyserBuf[i]);
    if (v > peak) peak = v;
  }
  return Math.min(1, peak);
}

let _warmCtx = null;
let _warmModuleReady = null;

// Firefox creates AudioContexts in a 'suspended' state when there is no
// preceding user-activation on the page (the "Join Session" click happened on
// the prejoin page, a separate navigation, so it doesn't carry over here).
// resume() calls made outside of a real gesture (e.g. from the status poll)
// silently no-op on Firefox, which is why pre-warming alone didn't fix
// truncated audio. Resuming synchronously from inside a real gesture handler
// is the only thing Firefox honors, so listen for the first interaction
// anywhere on the page and resume whichever audio contexts exist at that time.
function _resumeAudioContextsOnGesture() {
  for (const ctx of [_warmCtx, pcmCtx, opusCtx, downmixCtx]) {
    if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  }
}
['pointerdown', 'keydown', 'touchstart'].forEach((evt) => {
  document.addEventListener(evt, _resumeAudioContextsOnGesture, { capture: true, passive: true });
});

let videoStartTime = null;
let audioStartTime = null;
let screenStartTime = null;

let chunkIndex = { audio: 0, video: 0, screen: 0 };
// Finalize payload for each track, stashed by finalizeTrack() and consumed by
// _uploadAllRecordedChunks() once recording stops — upload is deferred until
// then, so there's no live queue to chain onto anymore.
let pendingFinalizeMeta = {};
// File System Access (see fsa-store.js): non-null only if this participant
// opted in on prejoin and the browser honored the re-grant on this page load.
// fsaOpenPromises lazily opens one real file per track on its first chunk.
let fsaDirHandle = null;
let fsaOpenPromises = {};
// Cached per-epoch: the take number local files for this recording run get
// named with (session title + participant scanned against the folder on
// disk once, then shared by every track so audio/video/screen all agree).
let fsaTakeNumberPromise = null;
// Holds a track's FSA file once a mid-recording write failure forces fallback
// to IndexedDB for the rest of that track — the bytes already committed to
// disk are still real data and must still be uploaded (as chunk 0) alongside
// whatever lands in IndexedDB afterward. See _persistChunk in upload.js.
let fsaFailedTracks = {};
// Serializes persistence per track so writes never overlap with fsa-store.js's
// periodic close()+reopen() flush cycle on the same track. See enqueueChunk.
let _persistQueues = { audio: Promise.resolve(), video: Promise.resolve(), screen: Promise.resolve() };
let uploadPending = false;
let recordingEpoch = '';
let recordingStarting = false;

let uploadStats = { queued: 0, completed: 0 };
let uploadHasError = false;

const MIRROR_KEY = 'podbooth:mirror-cam';
const DEVICE_KEY_MIC = 'podbooth:mic-device';
const DEVICE_KEY_CAM = 'podbooth:cam-device';
const DEVICE_KEY_SPK = 'podbooth:spk-device';
let activeSpkDeviceId = '';
let activeMicDeviceId = '';
let activeCamDeviceId = '';
let isSwitchingDevice = false;
let mirrorOff = false;

const TIMER_SHOW_KEY  = 'podbooth:timer-show-time';
const TIMER_QUEUE_KEY = 'podbooth:timer-queue';
const TIMER_POS_KEY   = 'podbooth:timer-position';
const TIMER_COLLAPSE_KEY = 'podbooth:timer-collapsed';
const timerQueue = [];
let timerState      = { active: false, paused: false, expired: false, topicIndex: -1, remaining: 0, total: 0, overtime: 0 };
let timerInterval   = null;
let timerThresholds = { yellow: 60, red: 30 };
let timerShowTime   = true;
let timerEditIndex  = -1;
let timerPosition   = 'top';
let timerCollapsed  = false;
let timerPopoutWin  = null;
let timerPopoutWatcher = null;

const raisedHands = new Map();
const handQueue = [];
let handRaised = false;

const remoteAudioTrackSids = new Map();

let viewMode = 'grid';
const VIEW_KEY = 'podbooth:view';
const pinnedIds = new Set();
let activeSpeakerTileId = null;
const tileOrder = [];

const participantLatency = new Map();
const participantRecStatus = new Map();
 // identity → {displayName, audioOk, videoOk, uploadBacklog, uploadError, ts}
let localRttMs = null;
let latencyInterval = null;

let statsInterval = null;
let prevRtcStats = {};

// ── DOM refs ─────────────────────────────────────────────────────────────────

const grid         = document.getElementById('video-grid');
const emptyMsg     = document.getElementById('empty-msg');
const stage        = document.getElementById('stage');
const filmstrip    = document.getElementById('filmstrip');
const btnView      = document.getElementById('btn-view');
const btnMic       = document.getElementById('btn-mic');
const btnCam       = document.getElementById('btn-cam');
const btnScreen    = document.getElementById('btn-screen');
const btnNewTopic  = document.getElementById('btn-new-topic');
const topicGroup   = document.getElementById('topic-group');
const topicInput   = document.getElementById('topic-input');
const btnRaiseHand = document.getElementById('btn-raise-hand');
const btnRecord    = document.getElementById('btn-record');
const btnStopRec   = document.getElementById('btn-stop-rec');
const recIndicator = document.getElementById('rec-indicator');
const recTime      = document.getElementById('rec-time');
const btnEnd       = document.getElementById('btn-end');
const btnLeave     = document.getElementById('btn-leave');
const btnAlert     = document.getElementById('btn-alert');
const alertPanel   = document.getElementById('alert-panel');
const alertCustom  = document.getElementById('alert-custom-input');
const btnAlertSend = document.getElementById('btn-alert-send');
const alertBanner  = document.getElementById('alert-banner');
const alertBannerText = document.getElementById('alert-banner-text');
const btnAlertDismiss = document.getElementById('btn-alert-dismiss');
const reconnectBanner = document.getElementById('reconnect-banner');
const reconnectBannerText = document.getElementById('reconnect-banner-text');
const btnShowShare = document.getElementById('btn-show-share');
const shareMenu    = document.getElementById('share-menu');
const shareLink    = document.getElementById('share-link');
const obsLink      = document.getElementById('obs-link');
const btnCopy      = document.getElementById('btn-copy');
const btnCopyObs   = document.getElementById('btn-copy-obs');
const toast        = document.getElementById('toast');
const btnChat      = document.getElementById('btn-chat');
const chatPanel    = document.getElementById('chat-panel');
const chatMessages = document.getElementById('chat-messages');
const chatInput    = document.getElementById('chat-input');
const btnChatSend  = document.getElementById('btn-chat-send');
const btnFiles     = document.getElementById('btn-files');
const filesPanel   = document.getElementById('files-panel');
const filesList    = document.getElementById('files-list');
const latencyWrap  = document.getElementById('latency-indicator-wrap');
const statsPanel   = document.getElementById('stats-panel');
const btnFullscreen = document.getElementById('btn-fullscreen');

const timerBar          = document.getElementById('timer-bar');
const timerTopicEl      = document.getElementById('timer-topic-name');
const timerCountEl      = document.getElementById('timer-countdown');
const timerNotesEl      = document.getElementById('timer-notes-row');
const timerProgressEl   = document.getElementById('timer-progress-fill');
const btnTimerEye       = document.getElementById('btn-timer-eye');
const btnTimerPos       = document.getElementById('btn-timer-pos');
const btnTimerPopout    = document.getElementById('btn-timer-popout');
const btnTimerPopoutPanel = document.getElementById('btn-timer-popout-panel');
const btnTimerCollapse   = document.getElementById('btn-timer-collapse');
const btnTimerBtn   = document.getElementById('btn-timer');
const timerPanel    = document.getElementById('timer-panel');
const btnTimerSettings  = document.getElementById('btn-timer-settings');
const timerThresholdsEl = document.getElementById('timer-thresholds');
const timerQueueEl  = document.getElementById('timer-queue-list');
const btnTimerAddTrigger = document.getElementById('btn-timer-add-trigger');
const timerAddFormEl = document.getElementById('timer-add-form');
const timerAddName  = document.getElementById('timer-add-name');
const timerAddDur   = document.getElementById('timer-add-dur');
const timerAddNotes = document.getElementById('timer-add-notes');
const btnTimerAdd    = document.getElementById('btn-timer-add');
const btnTimerCancel = document.getElementById('btn-timer-cancel');
const btnTimerSS     = document.getElementById('btn-timer-startstop');
const btnTimerP30   = document.getElementById('btn-timer-plus30');
const btnTimerSkip  = document.getElementById('btn-timer-skip');
const btnTimerStop  = document.getElementById('btn-timer-stop');
const timerYellowIn = document.getElementById('timer-yellow');
const timerRedIn    = document.getElementById('timer-red');

// ── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  const params = new URLSearchParams(window.location.search);
  displayName = (params.get('participant_name') || '').trim();
  let micDeviceId = params.get('mic_device_id') || '';
  let camDeviceId = params.get('cam_device_id') || '';
  try {
    if (!micDeviceId) micDeviceId = localStorage.getItem(DEVICE_KEY_MIC) || '';
    if (!camDeviceId) camDeviceId = localStorage.getItem(DEVICE_KEY_CAM) || '';
    activeSpkDeviceId = localStorage.getItem(DEVICE_KEY_SPK) || '';
  } catch (e) {}

  if (!displayName) {
    const base = `/join/${SESSION_ID}`;
    window.location.href = HOST_TOKEN ? `${base}?host_token=${encodeURIComponent(HOST_TOKEN)}` : base;
    return;
  }

  // Guests arrive here from the lobby with the identity the host already
  // admitted (see lobby.js) — reuse it so /api/token's admission check
  // matches. The host has no lobby/admission step, so falls back to a
  // freshly generated identity.
  identity = params.get('identity') || `${displayName}-${Math.random().toString(36).slice(2, 7)}`;

  // Phase 2 crash recovery: resend anything a previous tab/crash left
  // stranded in IndexedDB (write-through copies whose upload never
  // completed). Fire-and-forget — never block joining on it.
  if (typeof recoverOrphanedChunks === 'function') recoverOrphanedChunks();

  const resp = await fetch('/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: SESSION_ID,
      identity: identity,
      display_name: displayName,
      host_token: HOST_TOKEN,
    }),
  });
  if (!resp.ok) {
    showToast('Could not join session');
    return;
  }
  const { token } = await resp.json();

  room = new Room({
    // Lets LiveKit downscale what a *remote* participant renders/subscribes
    // to based on element visibility and estimated bandwidth. This only
    // affects the live call view over the network — local recording reads
    // straight from the camera/mic MediaStream, never from the published
    // RTP layers, so take quality here has zero effect on recorded output.
    adaptiveStream: true,
    dynacast: true,
    videoCaptureDefaults: {
      deviceId: camDeviceId || undefined,
      resolution: { width: 1920, height: 1080, frameRate: 30 },
    },
    videoPublishDefaults: {
      // Simulcast sends multiple encoded resolutions; a congested/lossy
      // link (e.g. a bad interconnect between a guest and this server) lets
      // subscribers fall back to a lower layer instead of the single stream
      // stalling outright. The full-res capture above is untouched, so the
      // local recording still gets the raw camera feed regardless of which
      // layer the network can currently carry.
      simulcast: true,
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      // Prefer dropping resolution over framerate under bandwidth pressure —
      // smoother motion reads better live than a sharper but janky feed.
      degradationPreference: 'maintain-framerate',
    },
    audioCaptureDefaults: {
      deviceId: micDeviceId || undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      // Some XLR/USB interfaces only carry signal on one physical channel.
      // We capture real stereo here and explicitly sum it down to mono in
      // applyMonoDownmix() below — relying on the browser's own implicit
      // mono downmix isn't safe: it's implementation-defined and was
      // observed to alias to a single fixed channel (silence on hardware
      // where only the other channel carries signal) rather than sum both.
      channelCount: 2,
    },
    audioPublishDefaults: {
      audioBitrate: 96000,
      dtx: false,
    },
  });

  if (IS_HOST && shareLink) {
    shareLink.value = JOIN_LINK;
  }
  if (IS_HOST && obsLink) {
    obsLink.value = `${BASE_URL}/obs/${SESSION_ID}?host_token=${encodeURIComponent(HOST_TOKEN)}`;
  }
  setupControls();
  pollSessionStatus();
  pollPendingGuests();
  window.addEventListener('beforeunload', onBeforeUnload);

  // Pre-warm the PCM worklet module so addModule() is already complete before
  // recording starts. On Firefox, addModule() can take 10+ seconds to compile
  // the worklet, causing only ~2s of audio to be captured when recording is
  // triggered by the status poll.
  if ('AudioWorklet' in window) {
    try {
      _warmCtx = new AudioContext({ sampleRate: 48000 });
      _warmModuleReady = _warmCtx.audioWorklet.addModule(`/static/js/pcm-worklet.js?v=${ASSET_V}`);
      _warmModuleReady.catch(() => { _warmCtx = null; _warmModuleReady = null; });
    } catch (e) {
      _warmCtx = null; _warmModuleReady = null;
    }
  }

  attachRoomEvents();
  setupDeviceButtons(micDeviceId, camDeviceId);

  try {
    await room.connect(LIVEKIT_URL, token);
    await room.localParticipant.enableCameraAndMicrophone();
    await applyMonoDownmix();

    // Build the PCM source→worklet graph now so it's already flowing real
    // audio by the time startPcmCapture() wants frames. On Firefox,
    // MediaStreamAudioSourceNode can take 10+ seconds before it delivers
    // real frames. Fire-and-forget: startPcmCapture() falls back if not ready.
    prewarmPcmGraph();
    initDeviceWatcher();

    renderLocalParticipant();
    for (const p of room.remoteParticipants.values()) {
      if (!p.identity.startsWith('obs-')) renderRemoteParticipant(p);
    }
    startLatencyMeasure();
  } catch (e) {
    console.error('LiveKit connection failed:', e);
    if (e?.name === 'NotAllowedError') {
      showToast('Microphone/camera access denied — your reverse proxy may be blocking the Permissions-Policy header');
    } else {
      showToast('Could not connect to room — check TURN/network config');
    }
  }

  try {
    const s = await fetch(`/api/session/${SESSION_ID}/status`).then(r => r.json());
    if (s.recording && !isRecording) {
      setRecordingUI(true);
      await startLocalRecording();
      showToast('Recording in progress — your track is being captured');
    }
  } catch (e) {}
}

// ── LiveKit room events ──────────────────────────────────────────────────────

function attachRoomEvents() {
  room.on(RoomEvent.ParticipantConnected, p => {
    if (p.identity.startsWith('obs-')) return;
    showToast(`${labelFor(p)} joined`);
    renderRemoteParticipant(p);
    if (handRaised) {
      broadcastData({ type: 'hand_raised', identity, displayName });
    }
    if (IS_HOST && isRecording) {
      broadcastData({ type: 'recording_started' });
    }
    if (IS_HOST && timerState.active) {
      broadcastTimerState();
    }
  });

  room.on(RoomEvent.ParticipantDisconnected, async p => {
    if (p.identity.startsWith('obs-')) return;
    showToast(`${labelFor(p)} left`);
    removeTile(`tile-${p.identity}`);
    removeTile(`tile-${p.identity}-screen`);
    removeFromQueue(p.identity);
    raisedHands.delete(p.identity);
    updateHandQueue();
    layoutTiles();

    // Spec: if the host drops, recording stops. Guests detect this via
    // the is_host flag in the participant's token metadata.
    if (!IS_HOST && isRecording && participantIsHost(p)) {
      showToast('Host disconnected — recording stopped');
      await stopLocalRecording();
      setRecordingUI(false);
      showLocalUploadButton();
      await waitForUploads();
    }
  });

  room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
    if (track.kind !== Track.Kind.Video && track.kind !== Track.Kind.Audio) return;

    // Store microphone SID before any tile check — TrackSubscribed can fire
    // before renderRemoteParticipant creates the tile, and we need the SID for force-mute.
    if (track.kind === Track.Kind.Audio && pub.source === Track.Source.Microphone) {
      const sid = track.sid || pub.trackSid;
      if (sid) remoteAudioTrackSids.set(participant.identity, sid);
    }

    if (pub.source === Track.Source.ScreenShare) {
      let tile = document.getElementById(`tile-${participant.identity}-screen`);
      if (!tile && track.kind === Track.Kind.Video) {
        tile = createTile(participant.identity + '-screen', false, `${labelFor(participant)} (screen)`);
        stage.appendChild(tile);
        layoutTiles();
      }
      if (tile && track.kind === Track.Kind.Video) attachVideoToTile(tile, track);
      return;
    }

    const tile = document.getElementById(`tile-${participant.identity}`);
    if (!tile) return;
    if (track.kind === Track.Kind.Video) attachVideoToTile(tile, track);
    if (track.kind === Track.Kind.Audio) {
      const audioEl = track.attach();
      if (audioEl && activeSpkDeviceId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(activeSpkDeviceId).catch(() => {});
      }
    }
    updateMuteIndicator(tile, participant);
    updateCameraCover(tile, participant);
  });

  room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
    // Note: do NOT remove screen tiles here. With adaptiveStream, an active
    // screen share that scrolls out of view can be auto-unsubscribed; removing
    // it here would wrongly drop a live share. Removal is driven by
    // TrackUnpublished / ParticipantDisconnected.
    const tile = document.getElementById(`tile-${participant.identity}`);
    if (tile) {
      updateMuteIndicator(tile, participant);
      updateCameraCover(tile, participant);
    }
  });

  room.on(RoomEvent.TrackUnpublished, (pub, participant) => {
    if (pub.source === Track.Source.ScreenShare) {
      removeTile(`tile-${participant.identity}-screen`);
      layoutTiles();
    }
  });

  // Our own screen share ended — covers the browser's native "Stop sharing" bar.
  room.on(RoomEvent.LocalTrackUnpublished, (pub) => {
    if (pub.source === Track.Source.ScreenShare) cleanupLocalScreen();
  });

  room.on(RoomEvent.TrackMuted, (pub, participant) => {
    const tile = document.getElementById(`tile-${participant.identity}`);
    if (tile) {
      updateMuteIndicator(tile, participant);
      updateCameraCover(tile, participant);
    }
    if (participant === room.localParticipant && pub.source === Track.Source.Microphone) {
      micMuted = true;
      btnMic?.classList.add('muted');
      btnMic?.closest('.device-btn-group')?.classList.add('muted');
    }
  });

  room.on(RoomEvent.TrackUnmuted, (pub, participant) => {
    const tile = document.getElementById(`tile-${participant.identity}`);
    if (tile) {
      updateMuteIndicator(tile, participant);
      updateCameraCover(tile, participant);
    }
    if (participant === room.localParticipant && pub.source === Track.Source.Microphone) {
      micMuted = false;
      btnMic?.classList.remove('muted');
      btnMic?.closest('.device-btn-group')?.classList.remove('muted');
    }
  });

  room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
    const tile = document.getElementById(`tile-${participant.identity}`);
    if (tile) updateQualityIndicator(tile, quality);
  });

  room.on(RoomEvent.ActiveSpeakersChanged, speakers => {
    const speakingIds = new Set(speakers.map(p => `tile-${p.identity}`));
    for (const id of tileOrder) {
      document.getElementById(id)?.classList.toggle('speaking', speakingIds.has(id));
    }
    const primary = speakers.length ? `tile-${speakers[0].identity}` : null;
    if (primary && primary !== activeSpeakerTileId) {
      activeSpeakerTileId = primary;
      if (viewMode === 'spotlight') layoutTiles();
    }
  });

  room.on(RoomEvent.DataReceived, async (data, sender) => {
    let msg;
    try { msg = JSON.parse(new TextDecoder().decode(data)); } catch (e) { console.warn('DataReceived: failed to parse payload', e); return; }

    if (msg.type === 'recording_started' && !IS_HOST) {
      if (!isRecording) {
        showCountdown().then(() => {
          setRecordingUI(true);
          startLocalRecording();
        });
      }
    }

    // Host only: this one rewrites recorded audio.
    if (msg.type === 'sync_beep' && !IS_HOST && sender && participantIsHost(sender)) {
      scheduleSyncBeep(msg.at_ms);
    }

    if (msg.type === 'recording_stopped' && !IS_HOST) {
      await stopLocalRecordingAndUpload();
    }
    if (msg.type === 'session_ended' && !IS_HOST) {
      handleSessionEnded();
    }
    if (msg.type === 'chat') {
      appendChatMessage(msg.identity, msg.displayName, msg.text, false);
      if (!chatPanel?.classList.contains('open')) {
        btnChat?.classList.add('chat-unread');
        showToast(`${msg.displayName}: ${msg.text.slice(0, 60)}`);
      }
    }
    if (msg.type === 'hand_raised') {
      if (!raisedHands.has(msg.identity)) {
        handQueue.push({ identity: msg.identity, displayName: msg.displayName });
      }
      raisedHands.set(msg.identity, msg.displayName);
      updateHandIndicator(msg.identity, true);
      updateHandQueue();
      showToast(`✋ ${msg.displayName} raised their hand`);
    }
    if (msg.type === 'hand_lowered') {
      removeFromQueue(msg.identity);
      raisedHands.delete(msg.identity);
      updateHandIndicator(msg.identity, false);
      updateHandQueue();
    }
    if (msg.type === 'timer_update' && !IS_HOST) {
      applyTimerUpdate(msg);
    }
    if (msg.type === 'timer_resync_request' && IS_HOST && timerState.active) {
      broadcastTimerState();
    }
    if (msg.type === 'force_unmute' && msg.identity === identity) {
      await room.localParticipant.setMicrophoneEnabled(true);
    }
    if (msg.type === 'alert') {
      showAlertBanner(msg.text);
    }
    if (msg.type === 'marker' && !IS_HOST) {
      const t = msg.recording_time_s ?? 0;
      const m = Math.floor(t / 60);
      const s = String(t % 60).padStart(2, '0');
      const timeStr = `${m}:${s}`;
      const text = msg.label ? `New topic at ${timeStr}: "${msg.label}"` : `New topic marked at ${timeStr}`;
      showToast(text, 5000);
    }
    if (msg.type === 'rec_status' && IS_HOST) {
      participantRecStatus.set(msg.identity, { ...msg, ts: Date.now() });
      renderParticipantRecStatus();
    }
    if (msg.type === 'latency_report') {
      participantLatency.set(msg.identity, msg.rttMs);
      const tile = document.getElementById(`tile-${msg.identity}`);
      updateLatencyBadge(tile, msg.rttMs);
      if (tile && localRttMs != null) {
        const badge = tile.querySelector('.latency-ms');
        if (badge) badge.title = `~${localRttMs + msg.rttMs}ms roundtrip`;
      }
    }
    if (msg.type === 'hand_cleared') {
      removeFromQueue(msg.identity);
      raisedHands.delete(msg.identity);
      updateHandIndicator(msg.identity, false);
      updateHandQueue();
      if (msg.identity === identity) {
        handRaised = false;
        btnRaiseHand?.classList.remove('active');
      }
    }
  });

  room.on(RoomEvent.Disconnected, () => {
    reconnectBanner?.classList.add('hidden');
    showToast('Disconnected from room');
  });

  // livekit-client retries the connection internally on a flaky/lossy link
  // (exactly the kind of path that also degrades single-flow uploads — see
  // upload.js) with zero UI feedback by default. Surface it so a guest sees
  // "reconnecting" instead of a silent freeze that looks like a hang.
  room.on(RoomEvent.Reconnecting, () => {
    if (reconnectBannerText) reconnectBannerText.textContent = 'Reconnecting to room…';
    reconnectBanner?.classList.remove('hidden');
  });

  room.on(RoomEvent.Reconnected, () => {
    reconnectBanner?.classList.add('hidden');
    showToast('Reconnected');
  });
}

function participantIsHost(p) {
  try {
    return JSON.parse(p.metadata || '{}').is_host === true;
  } catch (e) {
    return false;
  }
}

function labelFor(p) {
  return p.name || p.identity;
}

// ── Status polling (reconciliation safety net) ───────────────────────────────

function pollSessionStatus() {
  const intervalId = setInterval(async () => {
    try {
      const r = await fetch(`/api/session/${SESSION_ID}/status`);
      if (r.status === 404) {
        // Session is gone for good — nothing left to reconcile against, and
        // retrying forever just floods the server with 404s from a stale tab.
        clearInterval(intervalId);
        if (!IS_HOST) handleSessionEnded();
        return;
      }
      if (!r.ok) return;
      const data = await r.json();

      if (data.ended && !IS_HOST) {
        handleSessionEnded();
        return;
      }
      // Reconcile missed data-channel messages (guests only). Self-heal:
      // if the session is recording but nothing is actually capturing — a
      // prior start failed, or the start signal set the flag but recorders
      // never came up — (re)start. Keyed on real recorder state, not the
      // isRecording flag, so a latched flag can't strand us with no capture.
      if (!IS_HOST) {
        if (data.recording) {
          if (!isRecording) setRecordingUI(true);
          if (!hasActiveRecorders() && !recordingStarting) {
            await startLocalRecording();
          }
        } else if (isRecording) {
          await stopLocalRecording();
          setRecordingUI(false);
          showLocalUploadButton();
          await waitForUploads();
        }
        // Timer state is push-only over the data channel — a dropped message,
        // late join, or reconnect can leave a guest stuck on stale state with
        // nothing to re-trigger it. Ask the host to re-broadcast periodically.
        broadcastData({ type: 'timer_resync_request' });
      }
    } catch (e) {}
  }, 3000);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function broadcastData(msg) {
  if (!room?.localParticipant) { console.warn('broadcastData: no local participant, dropped', msg.type); return; }
  try {
    const encoded = new TextEncoder().encode(JSON.stringify(msg));
    await room.localParticipant.publishData(encoded, { reliable: true });
  } catch (e) {
    console.warn('broadcastData failed:', e);
  }
}


function initDeviceWatcher() {
  let knownIds = new Set();
  navigator.mediaDevices.enumerateDevices()
    .then(devices => { knownIds = new Set(devices.map(d => d.deviceId)); })
    .catch(() => {});
  navigator.mediaDevices.addEventListener('devicechange', () => {
    navigator.mediaDevices.enumerateDevices()
      .then(devices => {
        const newIds = new Set(devices.map(d => d.deviceId));
        if (activeMicDeviceId && knownIds.has(activeMicDeviceId) && !newIds.has(activeMicDeviceId)) {
          showToast('⚠ Microphone disconnected — select another in the mic menu', 7000);
        }
        if (activeCamDeviceId && knownIds.has(activeCamDeviceId) && !newIds.has(activeCamDeviceId)) {
          showToast('⚠ Camera disconnected — select another in the camera menu', 7000);
        }
        knownIds = newIds;
      })
      .catch(() => {});
  });
}

function renderParticipantRecStatus() {
  const wrap = document.getElementById('rstatus-peers-wrap');
  const list = document.getElementById('rstatus-peers');
  if (!wrap || !list) return;
  const now = Date.now();
  for (const [id, s] of participantRecStatus) {
    if (now - s.ts > 10000) participantRecStatus.delete(id);
  }
  if (participantRecStatus.size === 0) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  list.innerHTML = '';
  for (const [, s] of participantRecStatus) {
    const row = document.createElement('div');
    row.className = 'rec-status-row';
    const hasIssue = !s.audioOk || s.uploadError || s.uploadBacklog > 15;
    row.dataset.state = hasIssue ? 'warn' : 'ok';
    let statusText = 'OK';
    if (!s.audioOk) statusText = 'no audio';
    else if (s.uploadError) statusText = 'upload error';
    else if (s.uploadBacklog > 15) statusText = `${s.uploadBacklog} chunks queued`;
    const icon = document.createElement('span');
    icon.className = 'rstatus-icon';
    icon.textContent = hasIssue ? '⚠' : '✓';
    const label = document.createElement('span');
    label.className = 'rstatus-label';
    label.textContent = `${s.displayName}: ${statusText}`;
    row.appendChild(icon);
    row.appendChild(label);
    list.appendChild(row);
  }
}

function showToast(msg, duration = 3000) {
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), duration);
}

function onBeforeUnload(e) {
  if (isRecording) {
    stopLocalRecording();
    e.preventDefault();
    e.returnValue = '';
    return;
  }
  if (uploadPending) {
    e.preventDefault();
    e.returnValue = 'Recordings are still uploading. Leave anyway?';
  }
}

// ── Waiting room (host only) ──────────────────────────────────────────────────

let _waitroomTimer = null;
let _waitroomKnown = new Set(); // identities we've already shown a toast for
let _waitroomDismissed = new Set(); // identities the host hid from the panel (still pending server-side)

function playAdmitChime() {
  try {
    const ctx = new AudioContext();
    const freqs = [880, 1100, 1320];
    freqs.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = freq;
      osc.type = 'sine';
      const t = ctx.currentTime + i * 0.12;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.start(t);
      osc.stop(t + 0.35);
    });
    setTimeout(() => ctx.close(), 1500);
  } catch (e) {}
}

async function pollPendingGuests() {
  if (!IS_HOST) return;
  try {
    const r = await fetch(`/api/session/${SESSION_ID}/pending-guests`, { headers: { 'X-Host-Token': HOST_TOKEN } });
    if (!r.ok) return;
    const { guests: allGuests } = await r.json();
    const pendingIds = new Set(allGuests.map(g => g.identity));
    _waitroomDismissed.forEach(id => { if (!pendingIds.has(id)) _waitroomDismissed.delete(id); });
    const guests = allGuests.filter(g => !_waitroomDismissed.has(g.identity));
    renderWaitroomPanel(guests);
    // toast for newly-arrived guests
    guests.forEach(g => {
      if (!_waitroomKnown.has(g.identity)) {
        _waitroomKnown.add(g.identity);
        playAdmitChime();
        showToast(`${g.display_name} is waiting to join`, 5000);
        const panel = document.getElementById('waitroom-panel');
        const btn   = document.getElementById('btn-waitroom');
        if (panel) panel.style.display = 'flex';
        if (btn)   btn.style.display   = '';
      }
    });
  } catch (e) {
    // silent — network blips shouldn't spam console
  }
  _waitroomTimer = setTimeout(pollPendingGuests, 3000);
}

function renderWaitroomPanel(guests) {
  const list  = document.getElementById('waitroom-list');
  const badge = document.getElementById('waitroom-badge');
  const btn   = document.getElementById('btn-waitroom');
  if (!list) return;
  list.innerHTML = '';
  if (badge) badge.textContent = guests.length || '';
  if (guests.length === 0) {
    // auto-hide when queue drains
    const panel = document.getElementById('waitroom-panel');
    if (panel) panel.style.display = 'none';
    if (btn)   btn.style.display   = 'none';
    return;
  }
  if (btn) btn.style.display = '';
  guests.forEach(g => {
    const li = document.createElement('li');
    li.className = 'waitroom-item';
    const name = document.createElement('span');
    name.textContent = g.display_name;
    const admitBtn = document.createElement('button');
    admitBtn.className = 'waitroom-admit';
    admitBtn.textContent = 'Admit';
    admitBtn.addEventListener('click', async () => {
      admitBtn.disabled = true;
      await fetch(`/api/session/${SESSION_ID}/admit/${encodeURIComponent(g.identity)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host_token: HOST_TOKEN }),
      });
      li.remove();
      const remaining = list.querySelectorAll('.waitroom-item').length;
      if (badge) badge.textContent = remaining || '';
      if (remaining === 0) {
        const panel = document.getElementById('waitroom-panel');
        if (panel) panel.style.display = 'none';
        const btnW = document.getElementById('btn-waitroom');
        if (btnW) btnW.style.display = 'none';
      }
    });
    const denyBtn = document.createElement('button');
    denyBtn.className = 'waitroom-deny';
    denyBtn.textContent = 'Deny';
    denyBtn.addEventListener('click', async () => {
      denyBtn.disabled = true;
      await fetch(`/api/session/${SESSION_ID}/deny/${encodeURIComponent(g.identity)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host_token: HOST_TOKEN }),
      });
      li.remove();
      const remaining = list.querySelectorAll('.waitroom-item').length;
      if (badge) badge.textContent = remaining || '';
      if (remaining === 0) {
        const panel = document.getElementById('waitroom-panel');
        if (panel) panel.style.display = 'none';
        const btnW = document.getElementById('btn-waitroom');
        if (btnW) btnW.style.display = 'none';
      }
    });
    const dismissBtn = document.createElement('button');
    dismissBtn.className = 'waitroom-dismiss';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.title = 'Hide for now — the guest keeps waiting';
    dismissBtn.addEventListener('click', () => {
      _waitroomDismissed.add(g.identity);
      li.remove();
      const remaining = list.querySelectorAll('.waitroom-item').length;
      if (badge) badge.textContent = remaining || '';
      if (remaining === 0) {
        const panel = document.getElementById('waitroom-panel');
        if (panel) panel.style.display = 'none';
        const btnW = document.getElementById('btn-waitroom');
        if (btnW) btnW.style.display = 'none';
      }
    });
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;flex-shrink:0';
    actions.appendChild(admitBtn);
    actions.appendChild(denyBtn);
    actions.appendChild(dismissBtn);
    li.appendChild(name);
    li.appendChild(actions);
    list.appendChild(li);
  });
}

// ── Local upload (host + guest) ───────────────────────────────────────────────

function showLocalUploadButton() {
  const btn = document.getElementById('btn-local-upload');
  if (btn) btn.style.display = '';
}

function openLocalUpload() {
  const params = new URLSearchParams({ token: UPLOAD_TOKEN, participant: displayName });
  window.open(`/local-upload/${SESSION_ID}?${params}`, '_blank', 'noopener');
}

// ── Start ────────────────────────────────────────────────────────────────────

init().catch(err => {
  console.error(err);
  showToast('Failed to join — see console');
});
