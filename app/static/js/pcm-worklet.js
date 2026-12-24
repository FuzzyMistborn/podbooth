/**
 * pcm-worklet.js — Captures raw Float32 PCM from the audio graph and posts
 * channel buffers to the main thread. Output is silence (we only tap the signal).
 */
// The sync beep overwrites the mic samples, so it's identical on every track.
const BEEP_HZ = 1000;
const BEEP_SECONDS = 0.1;
const BEEP_AMPLITUDE = 0.5;

class PCMCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.beepFrames = []; // context frames the pending sync beeps start on
    this.port.onmessage = e => {
      if (e.data?.type === 'beep') {
        this.beepFrames.push(Math.round(e.data.at_time * sampleRate));
      } else if (e.data?.type === 'cancel_beeps') {
        this.beepFrames = [];
      }
      if (e.data?.type === 'drain') {
        // Echo back so the main thread knows all prior audio-frame messages
        // have been posted and are ahead of this reply in the port queue.
        this.port.postMessage({ type: 'drained' });
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0].length > 0) {
      const len = input[0].length;
      let mono;
      if (input.length === 1) {
        mono = input[0].slice();
      } else {
        // Mix down to mono — avoids silent-channel stereo from XLR/USB interfaces
        // that deliver signal on only one channel.
        mono = new Float32Array(len);
        for (const ch of input) {
          for (let i = 0; i < len; i++) mono[i] += ch[i];
        }
        const scale = 1 / input.length;
        for (let i = 0; i < len; i++) mono[i] *= scale;
      }
      this._post(mono);
    } else {
      // A transient device/OS buffer underrun can deliver an empty render
      // quantum (input.length 0, or a zero-length channel). Posting nothing
      // here would let the frame count fall behind real elapsed time —
      // video keeps pace via RAF independently, so the audio track would
      // drift progressively shorter with no gap for anything downstream to
      // detect. Post standard-length silence instead so frame count (and
      // therefore chunk_offset_s/expected_duration_s) stays in sync.
      this._post(new Float32Array(128));
    }
    return true; // keep processor alive
  }

  // Writes any beep samples falling in this block, then hands it over. `beeps`
  // lists the [from, to) ranges written, so muting can leave them in place.
  _post(mono) {
    const message = [mono];
    const length = Math.round(BEEP_SECONDS * sampleRate);
    for (const start of this.beepFrames) {
      const from = Math.max(0, start - currentFrame);
      const to = Math.min(mono.length, start + length - currentFrame);
      for (let i = from; i < to; i++) {
        const t = (currentFrame + i - start) / sampleRate;
        mono[i] = BEEP_AMPLITUDE * Math.sin(2 * Math.PI * BEEP_HZ * t);
      }
      if (to > from) (message.beeps ||= []).push([from, to]);
    }
    this.beepFrames = this.beepFrames.filter(start => currentFrame + mono.length < start + length);
    this.port.postMessage(message, [mono.buffer]);
  }
}
registerProcessor('pcm-capture', PCMCapture);
