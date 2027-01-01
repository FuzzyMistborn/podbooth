const { Room, RoomEvent, Track } = LivekitClient;

const grid     = document.getElementById('grid');
const errorMsg = document.getElementById('error-msg');

// identity → display name (set from metadata or participant name)
const nameMap = new Map();

// ── Audio mixing ──────────────────────────────────────────────────────────────
// Each subscribed audio track is routed through its own GainNode into a shared
// compressor/limiter before hitting the page's audio output. Without this, the
// browser just sums every participant's raw track at full volume, which clips
// hard as soon as more than one or two people are talking.

let audioCtx = null;
let compressor = null;
let mixOutput = null; // hidden <audio> element playing the compressed mix
const audioNodesByTrackId = new Map(); // track.sid → { source, gain, sink }

function ensureAudioGraph() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  compressor = audioCtx.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 24;
  compressor.ratio.value = 8;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  const dest = audioCtx.createMediaStreamDestination();
  compressor.connect(dest);

  mixOutput = document.createElement('audio');
  mixOutput.autoplay = true;
  mixOutput.srcObject = dest.stream;
  document.body.appendChild(mixOutput);
}

function attachAudioTrack(track) {
  if (audioNodesByTrackId.has(track.sid)) return; // connecting twice doubles the voice
  ensureAudioGraph();
  const stream = new MediaStream([track.mediaStreamTrack]);
  // Chromium (and so OBS) feeds Web Audio pure silence from a remote WebRTC
  // track unless a media element is also consuming it. This one stays muted:
  // the audible output is the mix.
  const sink = document.createElement('audio');
  sink.muted = true;
  sink.srcObject = stream;
  sink.play().catch(() => {});
  const source = audioCtx.createMediaStreamSource(stream);
  const gain = audioCtx.createGain();
  gain.gain.value = 0.7; // headroom per participant so the mix doesn't clip
  source.connect(gain).connect(compressor);
  audioNodesByTrackId.set(track.sid, { source, gain, sink });
}

function detachAudioTrack(track) {
  const nodes = audioNodesByTrackId.get(track.sid);
  if (!nodes) return;
  nodes.source.disconnect();
  nodes.gain.disconnect();
  nodes.sink.srcObject = null;
  audioNodesByTrackId.delete(track.sid);
}

// ── Layout ────────────────────────────────────────────────────────────────────

function layoutGrid() {
  const tiles = [...grid.querySelectorAll('.obs-tile')];
  const n = tiles.length;
  if (n === 0) { grid.style.gridTemplateColumns = '1fr'; return; }

  if (n === 1) {
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows   = '1fr';
  } else if (n === 2) {
    grid.style.gridTemplateColumns = '1fr 1fr';
    grid.style.gridTemplateRows   = '1fr';
  } else if (n <= 4) {
    grid.style.gridTemplateColumns = '1fr 1fr';
    grid.style.gridTemplateRows   = '1fr 1fr';
  } else if (n <= 6) {
    grid.style.gridTemplateColumns = 'repeat(3, 1fr)';
    grid.style.gridTemplateRows   = '1fr 1fr';
  } else if (n <= 9) {
    grid.style.gridTemplateColumns = 'repeat(3, 1fr)';
    grid.style.gridTemplateRows   = 'repeat(3, 1fr)';
  } else {
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    grid.style.gridTemplateRows   = `repeat(${rows}, 1fr)`;
  }
}

// ── Tile helpers ──────────────────────────────────────────────────────────────

function displayName(participant) {
  return nameMap.get(participant.identity) || participant.name || participant.identity;
}

function createTile(identity, name) {
  const existing = document.getElementById(`tile-${identity}`);
  if (existing) return existing;

  const tile = document.createElement('div');
  tile.className = 'obs-tile';
  tile.id = `tile-${identity}`;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;

  const cover = document.createElement('div');
  cover.className = 'tile-cover';

  const avatar = document.createElement('div');
  avatar.className = 'tile-cover-avatar';
  avatar.textContent = (name || '?').charAt(0);

  const coverName = document.createElement('div');
  coverName.className = 'tile-cover-name';
  coverName.textContent = name || '';

  cover.appendChild(avatar);
  cover.appendChild(coverName);

  const label = document.createElement('div');
  label.className = 'tile-label';
  label.textContent = name || identity;

  tile.appendChild(video);
  tile.appendChild(cover);
  tile.appendChild(label);

  grid.appendChild(tile);
  layoutGrid();
  return tile;
}

function removeTile(tileId) {
  const tile = document.getElementById(`tile-${tileId}`);
  if (tile) { tile.remove(); layoutGrid(); }
}

function attachVideo(tileId, track) {
  const tile = document.getElementById(`tile-${tileId}`);
  if (!tile) return;
  const video = tile.querySelector('video');
  track.attach(video);
  setCover(tileId, false);
}

// The avatar card shown whenever there's no live camera picture.
function setCover(tileId, shown) {
  const cover = document.getElementById(`tile-${tileId}`)?.querySelector('.tile-cover');
  if (cover) cover.style.display = shown ? '' : 'none';
}

function detachVideo(tileId) {
  const tile = document.getElementById(`tile-${tileId}`);
  if (!tile) return;
  const video = tile.querySelector('video');
  video.srcObject = null;
  setCover(tileId, true);
}

// ── Participants ──────────────────────────────────────────────────────────────
// All of these are safe to call repeatedly: LiveKit can report a track through
// an event during connect() as well as in the room's state right after it.

function addParticipant(p) {
  nameMap.set(p.identity, p.name || p.identity);
  createTile(p.identity, displayName(p));
  p.videoTrackPublications.forEach(pub => {
    if (pub.track && pub.isSubscribed) addTrack(pub.track, pub, p);
  });
  p.audioTrackPublications.forEach(pub => {
    if (pub.track && pub.isSubscribed) addTrack(pub.track, pub, p);
  });
}

function addTrack(track, pub, participant) {
  if (track.kind === Track.Kind.Audio) {
    attachAudioTrack(track);
    return;
  }
  const id = participant.identity;
  if (pub.source === Track.Source.Camera) {
    createTile(id, displayName(participant));
    attachVideo(id, track);
    // Turning a camera off mutes the track; it stays subscribed.
    if (pub.isMuted) setCover(id, true);
  } else if (pub.source === Track.Source.ScreenShare) {
    createTile(`${id}-screen`, `${displayName(participant)} (screen)`);
    attachVideo(`${id}-screen`, track);
  }
}

// ── Room connection ───────────────────────────────────────────────────────────
// A browser source runs unattended, so losing the room must never need a manual
// refresh: keep retrying until it's back or the session is over.

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60000;
const TOKEN_TIMEOUT_MS = 30000;
let retryMs = RETRY_MIN_MS;

function showError(text) {
  errorMsg.textContent = text;
  errorMsg.style.display = text ? 'flex' : 'none';
}

function clearStage() {
  grid.replaceChildren();
  layoutGrid();
  nameMap.clear();
  for (const nodes of audioNodesByTrackId.values()) {
    nodes.source.disconnect();
    nodes.gain.disconnect();
    nodes.sink.srcObject = null;
  }
  audioNodesByTrackId.clear();
}

// Temporary failures go to the console only: anything drawn here is on the stream.
function retryLater(reason) {
  console.warn(`OBS view: ${reason}; retrying in ${retryMs / 1000}s`);
  setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
}

async function connect() {
  let token;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), TOKEN_TIMEOUT_MS);
  try {
    const r = await fetch(`/api/session/${SESSION_ID}/obs-token`, {
      headers: { 'X-Host-Token': HOST_TOKEN },
      signal: abort.signal,
    });
    if (r.status === 403) { showError('Failed to get OBS token: access denied'); return; }
    // Session over or deleted: leave a clean black frame on the stream. Only on
    // the app's own answer — a proxy can 404 while the app is restarting.
    if (r.status === 404) {
      const body = await r.json().catch(() => null);
      if (body?.detail === 'Session not found or ended') return;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    ({ token } = await r.json());
  } catch (e) {
    retryLater(`token request failed (${e.message})`);
    return;
  } finally {
    clearTimeout(timeout);
  }

  const room = new Room({ adaptiveStream: true, dynacast: true });

  room.on(RoomEvent.ParticipantConnected, addParticipant);
  room.on(RoomEvent.TrackSubscribed, addTrack);

  room.on(RoomEvent.ParticipantDisconnected, p => {
    removeTile(p.identity);
    removeTile(`${p.identity}-screen`);
    nameMap.delete(p.identity);
  });

  room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
    if (track.kind === Track.Kind.Video) {
      if (pub.source === Track.Source.Camera) {
        detachVideo(participant.identity);
      } else if (pub.source === Track.Source.ScreenShare) {
        removeTile(`${participant.identity}-screen`);
      }
    }
    if (track.kind === Track.Kind.Audio) {
      detachAudioTrack(track);
    }
  });

  room.on(RoomEvent.TrackMuted, (pub, participant) => {
    if (pub.source === Track.Source.Camera) setCover(participant.identity, true);
  });

  room.on(RoomEvent.TrackUnmuted, (pub, participant) => {
    if (pub.source === Track.Source.Camera && pub.track) setCover(participant.identity, false);
  });

  try {
    await room.connect(LIVEKIT_URL, token);
  } catch (e) {
    clearStage();
    retryLater(`could not connect to room (${e.message})`);
    return;
  }
  retryMs = RETRY_MIN_MS;

  // Fires once LiveKit has given up on its own reconnect attempts.
  room.on(RoomEvent.Disconnected, () => {
    clearStage();
    retryLater('room disconnected');
  });

  // Render participants already in the room
  for (const p of room.remoteParticipants.values()) addParticipant(p);
}

connect();
