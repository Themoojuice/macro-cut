// Sound clean-up on the main thread: read the clip's sound once (WebCodecs), hand it to a background thread,
// get the cleaned version back, and play it in step with the preview.
import { WindowReader, activeTimeout } from './media.js';

// Decode the whole sound track into one Float32Array per channel, placed by timestamp on the clip's timeline.
export async function decodeAudio(clip, { onProgress = () => {}, signal } = {}) {
  const A = clip.audio;
  if (!A || !A.samples || !A.samples.length) throw new Error('This clip has no sound');
  const sr = A.sampleRate, nch = A.channels;
  const config = { codec: A.codec, sampleRate: sr, numberOfChannels: nch, description: A.description };
  const sup = await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!sup.supported) throw new Error('This browser can\'t read this clip\'s sound');
  const last = A.samples[A.samples.length - 1];
  const len = Math.ceil(Math.max(clip.duration, (last.ts + last.dur) / 1e6) * sr) + 4096;
  const chans = [...Array(nch)].map(() => new Float32Array(len));
  let err = null, wake = null, got = 0;
  const poke = () => { if (wake) { const w = wake; wake = null; w(); } };
  const dec = new AudioDecoder({
    output: ad => {
      try {
        const n = ad.numberOfFrames, at = Math.round(ad.timestamp * sr / 1e6), tmp = new Float32Array(n);
        for (let c = 0; c < Math.min(nch, ad.numberOfChannels); c++) {
          ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
          const a = Math.max(0, at), off = a - at, m = Math.min(n - off, len - a);
          if (m > 0) chans[c].set(tmp.subarray(off, off + m), a);
        }
        got = Math.max(got, at + n);
      } finally { ad.close(); }
    },
    error: e => { err = e; poke(); },
  });
  dec.addEventListener('dequeue', poke);
  dec.configure(config);
  const reader = new WindowReader(clip.file, 4 << 20, clip.original);
  const S = A.samples;
  for (let i = 0; i < S.length;) {
    if (signal && signal.aborted) { dec.close(); return null; }
    // read runs of back-to-back samples in one go
    let j = i + 1, end = S[i].offset + S[i].size;
    while (j < S.length && S[j].offset === end && end - S[i].offset < (2 << 20)) { end += S[j].size; j++; }
    const run = (await reader.read(S[i].offset, end - S[i].offset)).slice();
    for (let k = i, o = 0; k < j; o += S[k].size, k++) {
      while (dec.decodeQueueSize > 48 && !err) await activeTimeout(new Promise(r => { wake = r; }), 15000, 'sound decoder');
      if (err) throw err;
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: S[k].ts, duration: S[k].dur, data: run.subarray(o, o + S[k].size) }));
    }
    i = j;
    onProgress(i / S.length);
  }
  await activeTimeout(dec.flush(), 30000, 'sound decoder');
  dec.close();
  if (err) throw err;
  const n = Math.min(len, Math.max(got, Math.round(clip.duration * sr)));
  return { chans: chans.map(c => c.subarray(0, n)), sr };   // views: handed to the worker without a copy
}

// Owns the background thread. prepare(clip) reads the sound once; run(opts) cleans it (latest call wins).
export class SoundCleaner {
  constructor() { this.worker = null; this.clip = null; this.loading = null; this.seq = 0; this.runId = 0; this.pending = new Map(); this.sr = 0; }
  _worker() {
    if (!this.worker) {
      this.worker = new Worker(new URL('./sound-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = e => {
        const m = e.data, p = this.pending.get(m.id); if (!p) return;
        if (m.type === 'progress') p.onProgress(m.p);
        else { this.pending.delete(m.id); if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m); }
      };
      this.worker.onerror = e => { for (const p of this.pending.values()) p.reject(new Error(e.message || 'sound thread failed')); this.pending.clear(); this.worker = null; this.clip = null; this.loading = null; };
    }
    return this.worker;
  }
  _call(msg, transfer = [], onProgress = () => {}) {
    const id = ++this.seq, w = this._worker();
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, onProgress }); w.postMessage({ ...msg, id }, transfer); });
  }
  reset() { if (this.worker) this.worker.terminate(); this.worker = null; this.clip = null; this.loading = null; this.pending.clear(); }
  prepare(clip, onProgress) {
    if (this.clip === clip && this.loading) return this.loading;
    this.reset(); this.clip = clip;
    this.loading = (async () => {
      const pcm = await decodeAudio(clip, { onProgress });
      this.sr = pcm.sr;
      await this._call({ type: 'load', chans: pcm.chans, sr: pcm.sr }, pcm.chans.map(c => c.buffer));
      return true;
    })();
    this.loading.catch(() => { if (this.clip === clip) { this.clip = null; this.loading = null; } });
    return this.loading;
  }
  async run(opts, onProgress) {
    const id = ++this.runId;
    const m = await this._call({ type: 'run', opts }, [], onProgress);
    return { stale: id !== this.runId, out: m.out, info: m.info, sr: this.sr };
  }
}

// Plays the cleaned sound in step with the preview video (which is muted meanwhile).
export class CleanPlayer {
  constructor() { this.ctx = null; this.buf = null; this.src = null; this.at = 0; this.pos = 0; }
  get ready() { return !!this.buf; }
  unlock() {   // call from a tap: phones only allow sound after one
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch (e) { this.ctx = null; }
  }
  setSound(chans, sr) {
    this.stop();
    if (!chans) { this.buf = null; return; }
    const b = new AudioBuffer({ length: chans[0].length, numberOfChannels: chans.length, sampleRate: sr });
    chans.forEach((c, i) => b.copyToChannel(c, i));
    this.buf = b;
  }
  channels() { return this.buf ? [...Array(this.buf.numberOfChannels)].map((_, i) => this.buf.getChannelData(i)) : null; }
  latency() { return this.ctx ? (this.ctx.outputLatency || this.ctx.baseLatency || 0) : 0; }
  heardAt() { return this.src ? this.pos + (this.ctx.currentTime - this.at) - this.latency() : null; }
  start(t) {
    this.stop();
    if (!this.buf || !this.ctx || this.ctx.state !== 'running') return false;
    const s = this.ctx.createBufferSource(); s.buffer = this.buf; s.connect(this.ctx.destination);
    const lead = 0.03; this.at = this.ctx.currentTime + lead; this.pos = t + lead + this.latency();
    if (this.pos >= this.buf.duration) return false;
    s.start(this.at, Math.max(0, this.pos)); this.src = s;
    return true;
  }
  stop() { if (this.src) { try { this.src.stop(); } catch (e) { /* already stopped */ } this.src.disconnect(); this.src = null; } }
  // Every frame while playing: keep the sound within 80 ms of the picture; restart it after a seek or a jump.
  sync(want, t) {
    if (!want) { this.stop(); return false; }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    const h = this.heardAt();
    if (h == null || Math.abs(h - t) > 0.08) return this.start(t);
    return true;
  }
}
