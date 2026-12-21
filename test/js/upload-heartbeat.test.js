// The upload pass reports its own progress to /api/upload/progress so the
// host's dashboard can show who is still sending (and who went silent).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installGlobals, loadUploadModules, makeBlob, stubXhrUpload } from './harness.js';

loadUploadModules();

beforeEach(async () => {
  installGlobals();
  for (const rec of await idbGetAllChunks()) {
    await idbDeleteChunk(rec.sessionId, rec.identity, rec.epoch, rec.trackType, rec.chunkIndex);
  }
});

function progressReports(fetchMock) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes('/api/upload/progress'))
    .map(([, init]) => JSON.parse(init.body));
}

async function seedChunk(epoch) {
  await idbPutChunk({
    sessionId: SESSION_ID, identity, participant: displayName, epoch,
    trackType: 'audio', chunkIndex: 0, ext: 'raw', meta: {}, blob: makeBlob(10),
  });
}

describe('upload pass heartbeat', () => {
  it('reports uploading at the start and idle once the pass finishes cleanly', async () => {
    await seedChunk('hb-1');
    stubXhrUpload(() => ({ ok: true, status: 200 }));
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);

    await _uploadAllRecordedChunks('hb-1');

    const states = progressReports(fetchMock).map(r => r.state);
    expect(states[0]).toBe('uploading');
    expect(states[states.length - 1]).toBe('idle');
    const first = progressReports(fetchMock)[0];
    expect(first).toMatchObject({ session_id: SESSION_ID, participant: displayName, identity });
  });

  it('reports error when the pass ends with an upload failure', async () => {
    await seedChunk('hb-2');
    stubXhrUpload(() => ({ ok: false, status: 500 }));
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    try {
      const pass = _uploadAllRecordedChunks('hb-2').catch(() => {});
      await vi.runAllTimersAsync();
      await pass;
    } finally {
      vi.useRealTimers();
    }
    const states = progressReports(fetchMock).map(r => r.state);
    expect(states[states.length - 1]).toBe('error');
    expect(states).toContain('uploading');
  });

  it('a failing progress report never breaks the upload', async () => {
    await seedChunk('hb-3');
    const uploaded = [];
    stubXhrUpload((form) => { uploaded.push(form.get('epoch')); return { ok: true, status: 200 }; });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/upload/progress')) throw new Error('offline');
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    await _uploadAllRecordedChunks('hb-3');
    expect(uploaded).toEqual(['hb-3']);
  });
});
