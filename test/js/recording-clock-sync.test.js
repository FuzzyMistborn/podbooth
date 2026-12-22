// Track starts are stamped in server time, so exports line participants up
// even when their computers' clocks disagree.
import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import { installGlobals, loadUploadModules, loadRecordingModules } from './harness.js';

beforeAll(() => {
  installGlobals();
  loadUploadModules();
  loadRecordingModules();
});
afterEach(() => vi.restoreAllMocks());

describe('server clock sync', () => {
  it('adds no server timestamp before a sync succeeds', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline'));
    await syncServerClock();
    expect(_startTimes(1000)).toEqual({ start_time_ms: 1000 });
  });

  it('uses the offset from the shortest round trip', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    // [round trip, server clock minus performance.now() that sample implies]
    const samples = [[400, 5_000], [20, 9_000], [300, 1_000], [200, 2_000], [100, 3_000]];
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      const [rtt, offset] = samples.shift();
      const serverMs = 1.8e12 + offset + now + rtt / 2;
      now += rtt;
      return { ok: true, json: async () => ({ server_ms: serverMs }) };
    });

    await syncServerClock();

    expect(_startTimes(500)).toEqual({ start_time_ms: 500, captured_at_ms: 1.8e12 + 9_000 + 500 });
  });
});
