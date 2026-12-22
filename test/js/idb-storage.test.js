// idb-store.js storage-safety helpers: persistent-storage request and the
// free-space-aware quota check (recording is local-only until stop, so
// IndexedDB eviction or exhaustion loses the only copy of a take).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobals, loadUploadModules } from './harness.js';

loadUploadModules();

const GB = 1024 ** 3;

function stubStorage(storage) {
  vi.stubGlobal('navigator', { ...globalThis.navigator, storage });
}

afterEach(() => { vi.unstubAllGlobals(); installGlobals(); });

describe('idbRequestPersistence', () => {
  it('requests persistence and reports the browser\'s answer', async () => {
    const persist = vi.fn(async () => true);
    stubStorage({ persisted: async () => false, persist });
    expect(await idbRequestPersistence()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('does not re-request when already persistent', async () => {
    const persist = vi.fn(async () => true);
    stubStorage({ persisted: async () => true, persist });
    expect(await idbRequestPersistence()).toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it('reports false when the browser declines', async () => {
    stubStorage({ persisted: async () => false, persist: async () => false });
    expect(await idbRequestPersistence()).toBe(false);
  });

  it('returns null when the API is missing or throws', async () => {
    stubStorage({});
    expect(await idbRequestPersistence()).toBeNull();
    stubStorage({ persisted: async () => { throw new Error('boom'); }, persist: async () => true });
    expect(await idbRequestPersistence()).toBeNull();
  });
});

describe('idbCheckQuota', () => {
  it('flags a nearly full quota', async () => {
    stubStorage({ estimate: async () => ({ usage: 95 * GB, quota: 100 * GB }) });
    expect(await idbCheckQuota()).toMatchObject({ free: 5 * GB });
  });

  it('flags low absolute free space even when the share used is small', async () => {
    stubStorage({ estimate: async () => ({ usage: 0.5 * GB, quota: 1.2 * GB }) });
    const low = await idbCheckQuota();
    expect(low).not.toBeNull();
    expect(low.free).toBeLessThan(GB);
  });

  it('is quiet with plenty of room', async () => {
    stubStorage({ estimate: async () => ({ usage: 1 * GB, quota: 100 * GB }) });
    expect(await idbCheckQuota()).toBeNull();
  });
});
