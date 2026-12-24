// The sync beep: written into the recorded samples by the real PCM worklet, at
// an instant the host picks in server time.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installGlobals, loadRecordingModules } from './harness.js';

loadRecordingModules();

const RATE = 48000;

function makeWorklet() {
  let Processor;
  class Base { constructor() { this.port = { sent: [], postMessage(m) { this.sent.push(m); } }; } }
  const code = fs.readFileSync(new URL('../../app/static/js/pcm-worklet.js', import.meta.url), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', code)(Base, (_name, cls) => { Processor = cls; });
  return new Processor();
}

// Runs `blocks` render quanta of constant 0.25 input; returns the joined output.
function run(worklet, blocks) {
  for (let b = 0; b < blocks; b++) {
    globalThis.currentFrame = b * 128;
    worklet.process([[new Float32Array(128).fill(0.25)]]);
  }
  return worklet.port.sent.flatMap(m => Array.from(m[0]));
}

describe('PCM worklet', () => {
  beforeEach(() => { globalThis.sampleRate = RATE; });

  it('overwrites exactly 100ms with a tone at the requested sample', () => {
    const worklet = makeWorklet();
    worklet.port.onmessage({ data: { type: 'beep', at_time: 1000 / RATE } });
    const out = run(worklet, 60);
    const changed = out.flatMap((v, i) => (v === 0.25 ? [] : [i]));

    expect(changed[0]).toBe(1000);
    expect(changed.at(-1)).toBe(1000 + 4800 - 1);
    expect(Math.max(...out)).toBeCloseTo(0.5);
    expect(worklet.beepFrame).toBeNull();
  });

  it('keeps the beep, and only the beep, while the mic is muted', () => {
    const worklet = makeWorklet();
    worklet.port.onmessage({ data: { type: 'beep', at_time: 200 / RATE } });
    run(worklet, 3);
    installGlobals({ pcmCapturing: true, pcmCtx: { sampleRate: RATE }, micMuted: true });

    for (const data of worklet.port.sent) _onPcmMessage({ data });
    const kept = pcmBuffers.flatMap(block => Array.from(block[0]));

    expect(kept.slice(0, 200).every(v => v === 0)).toBe(true);
    expect(kept.slice(200).some(v => Math.abs(v) > 0.4)).toBe(true);
  });
});

describe('scheduling', () => {
  let posted, sent, toasts;

  beforeEach(async () => {
    vi.useFakeTimers();
    posted = []; sent = []; toasts = [];
    installGlobals({
      isRecording: true,
      recordingEpoch: 'take-1',
      pcmCapturing: true,
      pcmNode: { port: { postMessage: m => posted.push(m) } },
      pcmCtx: { currentTime: 10, sampleRate: RATE },
      showToast: m => toasts.push(m),
      broadcastData: async m => { sent.push(m); },
    });
    // Server clock = local performance.now() + 1,000,000ms.
    globalThis._fetchWithTimeout = async () => ({
      ok: true, json: async () => ({ server_ms: performance.now() + 1_000_000 }),
    });
    await syncServerClock();
  });
  afterEach(() => vi.useRealTimers());

  const serverNow = () => performance.now() + 1_000_000;

  it('host broadcasts an instant and schedules its own beep for it', async () => {
    const before = serverNow();
    await sendSyncBeep();

    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('sync_beep');
    expect(Math.abs(sent[0].at_ms - (before + 3500))).toBeLessThanOrEqual(1);
    expect(posted[0].type).toBe('beep');
    expect(posted[0].at_time).toBeCloseTo(13.5, 2);
  });

  it('a guest places the beep by server time, however late the message was', async () => {
    await scheduleSyncBeep(serverNow() + 1200);
    expect(posted[0].at_time).toBeCloseTo(11.2, 2);
  });

  it('skips a beep whose instant has passed', async () => {
    await scheduleSyncBeep(serverNow() - 50);
    expect(posted).toEqual([]);
    expect(toasts).toHaveLength(1);
  });

  it('says so when audio is not being captured as PCM', async () => {
    globalThis.pcmCapturing = false;
    await scheduleSyncBeep(serverNow() + 2000);
    expect(posted).toEqual([]);
    expect(toasts).toHaveLength(1);
  });

  it('STOP beeps first and only then stops the recording', async () => {
    const stop = vi.fn(async () => {});
    globalThis.stopRecording = stop;
    globalThis.btnStopRec = { disabled: false };
    const done = stopRecordingWithBeep();

    await vi.advanceTimersByTimeAsync(3600); // beep written, tail still running
    expect(posted).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();
    expect(btnStopRec.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(600);
    await done;
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not stop twice if the take ended during the closing countdown', async () => {
    const stop = vi.fn(async () => {});
    globalThis.stopRecording = stop;
    globalThis.btnStopRec = { disabled: false };
    const done = stopRecordingWithBeep();
    globalThis.isRecording = false;
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(stop).not.toHaveBeenCalled();
  });

  it('fires by itself after recording starts, but not once the take has ended', async () => {
    _scheduleAutoSyncBeep();
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(1);

    _scheduleAutoSyncBeep();
    globalThis.recordingEpoch = 'take-2';
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(1);
  });
});
