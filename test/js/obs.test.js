// Drives the real obs.js (the OBS browser source page) against a minimal DOM,
// Web Audio and LiveKit fake.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CODE = fs.readFileSync(path.resolve(__dirname, '../../app/static/js/obs.js'), 'utf8');

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.id = ''; this.className = ''; this.textContent = ''; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  replaceChildren() { this.children = []; }
  play() { return Promise.resolve(); }
  all() { return this.children.flatMap(c => [c, ...c.all()]); }
  querySelector(sel) {
    return this.all().find(c => (sel[0] === '.' ? c.className === sel.slice(1) : c.tag === sel)) || null;
  }
  querySelectorAll(sel) { return this.all().filter(c => c.className === sel.slice(1)); }
}

const Track = { Kind: { Audio: 'audio', Video: 'video' }, Source: { Camera: 'camera', ScreenShare: 'screen_share', Microphone: 'microphone' } };

const pub = (kind, source, sid, isMuted = false) => ({
  source, isMuted, isSubscribed: true,
  track: { kind, sid, mediaStreamTrack: {}, attach() {} },
});
const person = (identity, pubs) => ({
  identity, name: identity,
  videoTrackPublications: new Map(pubs.filter(p => p.track.kind === 'video').map(p => [p.track.sid, p])),
  audioTrackPublications: new Map(pubs.filter(p => p.track.kind === 'audio').map(p => [p.track.sid, p])),
});

// `room` scripts what each connection attempt finds.
function load({ participants = [], duringConnect, tokenStatus = () => 200, fetchImpl } = {}) {
  const body = new El('body');
  const grid = body.appendChild(new El('div'));
  const errorMsg = body.appendChild(new El('div'));
  const rooms = [];
  const sources = [];
  const created = [];
  const requests = [];
  const node = () => ({ connect: n => n, disconnect() {} });

  class Room {
    constructor() { this.handlers = {}; this.remoteParticipants = new Map(); rooms.push(this); }
    on(ev, fn) { this.handlers[ev] = fn; return this; }
    emit(ev, ...args) { this.handlers[ev]?.(...args); }
    async connect() {
      for (const p of participants) this.remoteParticipants.set(p.identity, p);
      duringConnect?.(this);
    }
  }
  const RoomEvent = new Proxy({}, { get: (_, k) => k });

  const ctx = vm.createContext({
    LivekitClient: { Room, RoomEvent, Track },
    document: {
      body,
      createElement: t => { const e = new El(t); created.push(e); return e; },
      getElementById: id => (id === 'grid' ? grid : id === 'error-msg' ? errorMsg : body.all().find(e => e.id === id) || null),
    },
    window: {
      AudioContext: class {
        createDynamicsCompressor() {
          const p = () => ({ value: 0 });
          return { ...node(), threshold: p(), knee: p(), ratio: p(), attack: p(), release: p() };
        }
        createMediaStreamDestination() { return { stream: {} }; }
        createMediaStreamSource(stream) { sources.push(stream); return node(); }
        createGain() { return { ...node(), gain: { value: 1 } }; }
      },
    },
    MediaStream: class {},
    fetch: async (url, opts) => {
      requests.push({ url, opts });
      if (fetchImpl) { const res = await fetchImpl(requests.length, opts); if (res) return res; }
      const status = tokenStatus();
      const body = status === 200 ? { token: 't' } : status === 404 ? { detail: 'Session not found or ended' } : {};
      return { ok: status === 200, status, json: async () => body };
    },
    AbortController,
    console: { warn() {} },
    clearTimeout: id => clearTimeout(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    SESSION_ID: 's', HOST_TOKEN: 'h', LIVEKIT_URL: 'ws://x',
  });
  vm.runInContext(CODE, ctx);

  const tiles = () => grid.querySelectorAll('.obs-tile');
  return {
    rooms, sources, created, requests, errorMsg,
    tileIds: () => tiles().map(t => t.id),
    covered: id => tiles().find(t => t.id === id).querySelector('.tile-cover').style.display !== 'none',
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('OBS view', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('gives every audio track a muted media element, or Chromium mixes silence', async () => {
    const view = load({ participants: [person('a', [pub('audio', 'microphone', 'A1')])] });
    await settle();
    const sinks = view.created.filter(e => e.tag === 'audio' && e.muted);
    expect(sinks.map(e => e.srcObject)).toEqual([view.sources[0]]);
  });

  it('does not duplicate tiles or voices for tracks announced during connect', async () => {
    const screen = pub('video', 'screen_share', 'S1');
    const mic = pub('audio', 'microphone', 'A1');
    const a = person('a', [screen, mic]);
    const view = load({
      participants: [a],
      duringConnect: room => {
        room.emit('TrackSubscribed', screen.track, screen, a);
        room.emit('TrackSubscribed', mic.track, mic, a);
      },
    });
    await settle();
    expect(view.tileIds().sort()).toEqual(['tile-a', 'tile-a-screen']);
    expect(view.sources).toHaveLength(1);
  });

  it('covers a camera that is off, at load and when toggled', async () => {
    const off = pub('video', 'camera', 'V1', true);
    const on = pub('video', 'camera', 'V2');
    const b = person('b', [on]);
    const view = load({ participants: [person('a', [off]), b] });
    await settle();
    expect(view.covered('tile-a')).toBe(true);
    expect(view.covered('tile-b')).toBe(false);
    view.rooms[0].emit('TrackMuted', on, b);
    expect(view.covered('tile-b')).toBe(true);
    view.rooms[0].emit('TrackUnmuted', on, b);
    expect(view.covered('tile-b')).toBe(false);
  });

  it('rejoins after the room drops, and stops once the session is over', async () => {
    let status = 200;
    const view = load({ participants: [person('a', [])], tokenStatus: () => status });
    await settle();

    view.rooms[0].emit('Disconnected');
    expect(view.tileIds()).toEqual([]);
    status = 502;
    await vi.advanceTimersByTimeAsync(5000);
    status = 200;
    await vi.advanceTimersByTimeAsync(10000);
    expect(view.rooms).toHaveLength(2);
    expect(view.tileIds()).toEqual(['tile-a']);
    expect(view.errorMsg.textContent).toBe('');

    view.rooms[1].emit('Disconnected');
    status = 404;
    await vi.advanceTimersByTimeAsync(60000);
    expect(view.rooms).toHaveLength(2);
    expect(view.errorMsg.textContent).toBe('');
  });

  it('keeps retrying through a 404 that did not come from the app', async () => {
    const proxy404 = { ok: false, status: 404, json: async () => { throw new SyntaxError('not JSON'); } };
    const view = load({ fetchImpl: n => (n === 1 ? proxy404 : null) });
    await vi.advanceTimersByTimeAsync(5000);
    expect(view.rooms).toHaveLength(1);
  });

  it('keeps temporary errors off the stream and backs off', async () => {
    let status = 502;
    const view = load({ tokenStatus: () => status });
    await vi.advanceTimersByTimeAsync(5000 + 10000 + 20000 + 40000 + 60000);
    expect(view.requests).toHaveLength(6);
    expect(view.errorMsg.textContent).toBe('');

    status = 200;
    await vi.advanceTimersByTimeAsync(60000);
    status = 502;
    view.rooms[0].emit('Disconnected');
    await vi.advanceTimersByTimeAsync(5000); // delay is back to the minimum
    expect(view.requests).toHaveLength(8);
  });

  it('gives up on a token request that never answers and tries again', async () => {
    const hang = opts => new Promise((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
    const view = load({ fetchImpl: (n, opts) => (n === 1 ? hang(opts) : null) });
    await vi.advanceTimersByTimeAsync(30000 + 5000);
    expect(view.rooms).toHaveLength(1);
  });

  it('sends the host token as a header, not in the URL', async () => {
    const view = load();
    await settle();
    expect(view.requests[0].url).toBe('/api/session/s/obs-token');
    expect(view.requests[0].opts.headers['X-Host-Token']).toBe('h');
  });
});
