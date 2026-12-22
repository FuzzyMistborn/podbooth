// Upload speed cap honoured across concurrent workers, permanent HTTP errors
// failing fast instead of retrying for 10 minutes, and jittered backoff.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installGlobals, loadUploadModules, stubXhrUpload, makeBlob } from './harness.js';

loadUploadModules();

// upload.js's const/let bindings live in the script's own eval scope (only
// function declarations become globals), so the key and cap are spelled out
// here, and the throttle's reservation clock is "reset" by jumping the fake
// clock far past wherever the previous test left it.
const SPEED_KEY = 'podbooth:upload-speed';
const LOW_CAP = 250 * 1024;

let clockBase = Date.now();
beforeEach(() => {
  installGlobals();
  vi.useFakeTimers();
  clockBase += 24 * 3600 * 1000;  // strictly later than any reservation a previous test made
  vi.setSystemTime(clockBase);
});
afterEach(() => { vi.useRealTimers(); localStorage.removeItem(SPEED_KEY); });

describe('_throttleForUpload', () => {
  it('spaces concurrent callers out instead of releasing them together', async () => {
    localStorage.setItem(SPEED_KEY, 'low');
    const chunk = LOW_CAP;                                          // 1 s of upload each
    const releasedAt = [];
    const t0 = Date.now();
    const calls = Array.from({ length: 4 }, () =>
      _throttleForUpload(chunk).then(() => releasedAt.push(Date.now() - t0)));

    await vi.advanceTimersByTimeAsync(4000);
    await Promise.all(calls);

    // 4 workers' chunks leave one second apart (0, 1, 2, 3 s), so the
    // average rate is the cap — not all four at once after the first wait.
    expect(releasedAt).toEqual([0, 1000, 2000, 3000]);
  });

  it('does nothing with no cap', async () => {
    let done = false;
    _throttleForUpload(10 ** 12).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it('wakes immediately when cancelled while waiting', async () => {
    localStorage.setItem(SPEED_KEY, 'low');
    await _throttleForUpload(LOW_CAP * 60);   // books the next minute of upload time
    const ac = new AbortController();
    let done = false;
    _throttleForUpload(1000, ac.signal).then(() => { done = true; });
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });
});

describe('403 / 404 / 413 handling', () => {
  it.each([403, 404, 413])('gives up on a persistent HTTP %i after 4 attempts, not after 10 minutes', async (status) => {
    let attempts = 0;
    stubXhrUpload(() => { attempts++; return { ok: false, status }; });
    const p = uploadChunkWithRetry(makeBlob(), 'audio', 0, 'webm', 'e1', {}, 's', 'id', 'P');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await p).toBe(false);
    expect(attempts).toBe(4);
    expect(uploadHasError).toBe(true);
  });

  it.each([403, 404])('rides out a short HTTP %i blip (proxy restart, "Re-open uploads")', async (status) => {
    let attempts = 0;
    stubXhrUpload(() => { attempts++; return attempts < 3 ? { ok: false, status } : { ok: true, status: 200 }; });
    const p = uploadChunkWithRetry(makeBlob(), 'audio', 0, 'webm', 'e1', {}, 's', 'id', 'P');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await p).toBe(true);
    expect(attempts).toBe(3);
  });

  it('a transient 500 does not count toward the 403/404/413 limit', async () => {
    let attempts = 0;
    const seq = [500, 403, 500, 403, 500, 403, 200];
    stubXhrUpload(() => { const st = seq[attempts++]; return { ok: st === 200, status: st }; });
    const p = uploadChunkWithRetry(makeBlob(), 'audio', 0, 'webm', 'e1', {}, 's', 'id', 'P');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await p).toBe(true);
  });

  it('finalize keeps its full retry budget on a 403 (the chunks are already deleted)', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => (++calls < 4 ? { ok: false, status: 403 } : { ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const p = _sendFinalizeWithRetry('audio', {});
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await p).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.unstubAllGlobals();
  });
});

describe('_retryDelayMs', () => {
  it('stays within ±50% of the linear backoff and caps at 15s', () => {
    for (const attempt of [1, 3, 20]) {
      const base = Math.min(1000 * attempt, 15000);
      for (let i = 0; i < 50; i++) {
        const d = _retryDelayMs(attempt);
        expect(d).toBeGreaterThanOrEqual(base * 0.5);
        expect(d).toBeLessThan(base * 1.5);
      }
    }
  });

  it('actually varies', () => {
    expect(new Set(Array.from({ length: 20 }, () => _retryDelayMs(5))).size).toBeGreaterThan(1);
  });
});
