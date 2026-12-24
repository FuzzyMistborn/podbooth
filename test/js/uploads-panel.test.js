// The host's studio Uploads button/panel: summary levels, the polling
// request (host token header), when the button appears, the badge, and
// the rows rendered into the panel.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeEl, installGlobals, loadUploadsPanelModules, resetUploadsPanelState } from './harness.js';

loadUploadsPanelModules();

let els;
function installDom() {
  els = {
    'btn-uploads': fakeEl(), 'uploads-badge': fakeEl(),
    'uploads-panel': fakeEl(), 'uploads-list': fakeEl(),
  };
  els['btn-uploads'].style.display = 'none';
  els['uploads-panel'].style.display = 'none';
  const rows = [];
  els['uploads-list'].appendChild = (li) => rows.push(li);
  els.rows = rows;
  installGlobals({
    HOST_TOKEN: 'host-secret',
    document: {
      getElementById: (id) => els[id] ?? null,
      createElement: () => ({ ...fakeEl(), appendChild() {}, }),
    },
  });
}

function respond(body) {
  const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// The module's poll intervals (top-level consts aren't visible outside the eval)
const BUSY_MS = 4000, IDLE_MS = 15000, NUDGE_MS = 2000;

beforeEach(() => { vi.useFakeTimers(); installDom(); resetUploadsPanelState(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('summarizeUploadStatus', () => {
  const sum = (...states) => summarizeUploadStatus({ participants: states.map(state => ({ participant: 'x', state })) });
  it('is idle when everyone is done, or nobody is listed', () => {
    expect(sum('idle', 'idle').level).toBe('idle');
    expect(summarizeUploadStatus({ participants: [] }).level).toBe('idle');
    expect(summarizeUploadStatus(null).level).toBe('idle');
  });
  it('is busy while anyone is uploading or processing, counting them', () => {
    expect(sum('idle', 'uploading', 'processing')).toMatchObject({ level: 'busy', active: 2 });
  });
  it('is a problem when someone is stalled or failed, even if others are busy', () => {
    expect(sum('uploading', 'stalled')).toMatchObject({ level: 'problem', bad: 1 });
    expect(sum('failed').level).toBe('problem');
  });
});

describe('unfinishedUploadNote', () => {
  const p = (participant, state) => ({ participant, state });
  it('names stalled and failed participants for the End Session prompt', () => {
    const note = unfinishedUploadNote([p('Gus', 'stalled'), p('Cara', 'failed'), p('Hana', 'uploading')]);
    expect(note).toMatch(/No response from Gus/);
    expect(note).toMatch(/Upload failed for Cara/);
    expect(note).not.toMatch(/Hana/);
  });
  it('is empty when nothing stopped short', () => {
    expect(unfinishedUploadNote([p('Hana', 'idle'), p('Sam', 'processing')])).toBe('');
  });
});

describe('uploadStateText', () => {
  it('shows a percentage only while uploading', () => {
    expect(uploadStateText({ state: 'uploading', fraction: 0.52 })).toBe('Uploading · 52%');
    expect(uploadStateText({ state: 'uploading', fraction: null })).toBe('Uploading');
    expect(uploadStateText({ state: 'stalled' })).toBe('No response');
    expect(uploadStateText({ state: 'idle' })).toBe('Done');
  });
});

describe('studio Uploads button', () => {
  it('polls wrap-up-status with the host token', async () => {
    const f = respond({ participants: [] });
    await pollUploadStatus();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('/api/session/sess-1/wrap-up-status');
    expect(init.headers['X-Host-Token']).toBe('host-secret');
  });

  it('stays hidden until something has uploaded, then shows with a count badge', async () => {
    respond({ participants: [{ participant: 'Alice', state: 'idle' }] });
    await pollUploadStatus();
    expect(els['btn-uploads'].style.display).toBe('none');

    respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.3 }, { participant: 'Bob', state: 'uploading', fraction: 0.1 }] });
    await pollUploadStatus();
    expect(els['btn-uploads'].style.display).toBe('');
    expect(els['uploads-badge'].textContent).toBe('2');
    expect(els['uploads-badge'].className).toContain('busy');
  });

  it('shows a tick once everyone has finished, and a ! for a stalled guest', async () => {
    respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.3 }] });
    await pollUploadStatus();
    respond({ participants: [{ participant: 'Alice', state: 'idle' }] });
    await pollUploadStatus();
    expect(els['uploads-badge'].textContent).toBe('✓');

    respond({ participants: [{ participant: 'Alice', state: 'stalled' }] });
    await pollUploadStatus();
    expect(els['uploads-badge'].textContent).toBe('!');
    expect(els['uploads-badge'].className).toContain('problem');
  });

  it('polls fast while busy and slowly when idle', async () => {
    respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.5 }] });
    const f = respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.5 }] });
    await pollUploadStatus();
    await vi.advanceTimersByTimeAsync(BUSY_MS + 10);
    expect(f.mock.calls.length).toBeGreaterThanOrEqual(2);

    const g = respond({ participants: [{ participant: 'Alice', state: 'idle' }] });
    await pollUploadStatus();           // goes idle → next poll is the slow one
    const before = g.mock.calls.length;
    await vi.advanceTimersByTimeAsync(BUSY_MS + 10);
    expect(g.mock.calls.length).toBe(before);   // not yet
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(g.mock.calls.length).toBeGreaterThan(before);
  });

  it('nudgeUploadStatus shows the button right away and polls shortly after', async () => {
    const f = respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.1 }] });
    nudgeUploadStatus();
    await vi.advanceTimersByTimeAsync(NUDGE_MS + 10);
    expect(f).toHaveBeenCalled();
    expect(els['btn-uploads'].style.display).toBe('');
  });

  it('a failing poll never throws and keeps polling', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await expect(pollUploadStatus()).resolves.toBeUndefined();
  });

  it('renders one row per participant when the panel is open', async () => {
    els['uploads-panel'].style.display = 'flex';
    respond({ participants: [{ participant: 'Alice', state: 'uploading', fraction: 0.4 }, { participant: 'Bob', state: 'idle' }] });
    await pollUploadStatus();
    expect(els.rows).toHaveLength(2);
  });
});
