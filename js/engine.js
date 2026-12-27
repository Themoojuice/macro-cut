// Analysis (motion tracking) and export (frame-accurate WebCodecs render → MP4).
/* global Mp4Muxer */
import { decodeRange, WindowReader, hdrMode, activeNow, whenVisible, reclaimed } from './media.js';
import { decodeAudio } from './soundctl.js';
import { Downscaler, Renderer, yieldNow } from './gpu.js';
import { MotionTracker, frameSharpness, frameAt, fillGaps, denseFlow, buildPyramid, globalShift, chainField, grainSigma, frameFraming, FRAMING_N } from './core.js';
import { FocusBuild } from './focus.js';
import { BandProbe, fitBands } from './band.js';
import { EV_N } from './expo.js';
import { Stopwatch } from './stopwatch.js';

export function frameInfo(clip, f) {
  const odd = (clip.rotation / 90) & 1;
  return {
    texW: f.displayWidth, texH: f.displayHeight,
    dispW: odd ? f.displayHeight : f.displayWidth, dispH: odd ? f.displayWidth : f.displayHeight,
    rot: clip.rotation / 90,
    hdr: hdrMode(clip, f.colorSpace),
  };
}

// The correction for one frame (js/app/base.js debandFn), noting in its info when that converts the HDR signal.
function fixFor(deband, t, info) { const d = deband ? deband(t, info) : null; if (d && d.hdr) info.hdr = 0; return d; }

const tick = () => new Promise(r => setTimeout(r, 0));

export function analysisSize(clip) {
  const A = clip.dispW / clip.dispH, short = 360;
  return A >= 1 ? [Math.round(short * A / 2) * 2, short] : [short, Math.round(short / A / 2) * 2];
}

// Tracks motion on a background thread (falls back to this thread if workers are unavailable). The same thread
// measures flicker stripes and the glow on each frame, and fits the stripes once every frame is in (fit()).
function makeTrackerChannel(w, h, roi, q = 0) {
  return new Promise(resolve => {
    let worker = null;
    try { worker = new Worker(new URL('./track-worker.js', import.meta.url), { type: 'module' }); } catch (e) { worker = null; }
    if (!worker) return resolve(makeInline());
    const handlers = { result: null, fit: null };
    const free = [];
    let ready = false;
    const t = setTimeout(() => { if (!ready) { worker.terminate(); worker = null; resolve(makeInline()); } }, 4000);
    function makeInline() {
      const tr = new MotionTracker(w, h, { roi }), g = new Float32Array(w * h), probe = new BandProbe(w, h, q), store = [];
      let lastI = -2;
      return {
        inline: true,
        push(i, px, onResult) {
          for (let k = 0; k < g.length; k++) g[k] = px[k];
          const r = tr.push(g);
          if (i !== lastI + 1) probe.prev = null;
          lastI = i;
          let b = null;
          try { b = probe.push(px, r.C, r.ok); store[i] = b.prof ? { prof: b.prof, shift: b.shift } : null; } catch (e) { b = null; }
          onResult({ i, C: r.C, ok: r.ok, inliers: r.inliers, sharp: frameSharpness(g, w, h), glow: b ? b.glow : null, ev: b ? b.ev : null });
        },
        async fit(times) { try { return fitBands(store, times, { n: probe.n, nb: probe.nb, q }); } catch (e) { return { found: false, why: String(e && e.message || e) }; } },
        close() {},
      };
    }
    worker.onmessage = e => {
      const m = e.data;
      if (m.type === 'ready') { ready = true; clearTimeout(t); resolve(chan); }
      else if (m.type === 'result') { free.push(m.buf); handlers.result && handlers.result(m); }
      else if (m.type === 'fit') { const f = handlers.fit; handlers.fit = null; if (f) f(m.model); }
    };
    worker.onerror = e => {
      if (!ready) { clearTimeout(t); resolve(makeInline()); return; }
      chan.failed = (e && e.message) || 'motion tracker crashed';
      handlers.result && handlers.result(null);
      if (handlers.fit) { const f = handlers.fit; handlers.fit = null; f(null); }
    };
    const chan = {
      inline: false,
      push(i, px, onResult) {
        handlers.result = onResult;
        const buf = free.pop() || new ArrayBuffer(w * h);
        new Uint8Array(buf).set(px);
        worker.postMessage({ type: 'frame', i, buf }, [buf]);
      },
      fit(times) { return new Promise(res => { handlers.fit = res; worker.postMessage({ type: 'fit', times }); }); },
      close() { worker.terminate(); },
    };
    worker.postMessage({ type: 'init', w, h, roi, q });
  });
}

// Returns { C: Array<[a,b,tx,ty]>, ok: Uint8Array, sharp: Float32Array, inliers: Uint16Array, band (flicker stripes,
// js/band.js; null if not measured), glow: { cx, cy, g, dark } per frame (glow centre, height units; glow amount; dark share),
// frm: FRAMING_N per frame (core.js frameFraming: blown-out share, share of each edge the lit picture touches),
// ev: EV_N per frame (js/expo.js: how the brightness moved since the frame before, and the picture's brightness spread),
// evHdr: whether that was on an unconverted HDR signal (frameInfo().hdr) }
export async function analyseClip(clip, { roi = null, onProgress = () => {}, signal } = {}) {
  const [w, h] = analysisSize(clip);
  const ds = new Downscaler(w, h);
  const chan = await makeTrackerChannel(w, h, roi, (clip.rotation / 90) & 3);
  const N = clip.times.length;
  const glow = { cx: new Float32Array(N).fill(NaN), cy: new Float32Array(N).fill(NaN), g: new Float32Array(N), dark: new Float32Array(N).fill(NaN) };
  const idx = new Map();
  clip.times.forEach((t, i) => idx.set(Math.round(t * 1e6), i));
  const C = new Array(N).fill(null), ok = new Uint8Array(N), sharp = new Float32Array(N), inl = new Uint16Array(N);
  const frm = new Float32Array(N * FRAMING_N), ev = new Float32Array(EV_N * N);
  const px = new Uint8Array(w * h), rgba = new Uint8Array(w * h * 4);
  let band = null, evHdr = 0;
  // small copies are read back without stalling: a few frames in flight between the GPU and the tracker
  const FLY = 3, ring = [], flying = [];
  for (let k = 0; k < FLY; k++) ring.push(ds.makePackBuffer(w * h * 4));
  let sent = 0, done = 0, last = performance.now(), wake = null, slot = 0;
  const onResult = r => {
    if (r) {
      C[r.i] = r.C; ok[r.i] = r.ok ? 1 : 0; inl[r.i] = r.inliers; sharp[r.i] = r.sharp; done++;
      if (r.ev) ev.set(r.ev, EV_N * r.i);
      if (r.glow) { glow.cx[r.i] = r.glow[0]; glow.cy[r.i] = r.glow[1]; glow.g[r.i] = r.glow[2]; glow.dark[r.i] = r.glow[3]; }
    }
    if (wake) { const f = wake; wake = null; f(); }
  };
  const waitFor = cond => new Promise((res, rej) => {
    const chk = () => (chan.failed ? rej(new Error(chan.failed)) : cond() ? res() : (wake = chk)); chk();
  });
  const sendOldest = async () => {
    const x = flying.shift();
    await ds.waitFence(x.fence);
    ds.collect(x.pb, rgba);
    for (let a = 0, b = 0; b < px.length; a += 4, b++) px[b] = rgba[a];
    frm.set(frameFraming(rgba, w, h), FRAMING_N * x.i);
    chan.push(x.i, px, onResult); sent++;
    if (sent - done > 6) await waitFor(() => sent - done <= 3);   // keep the worker fed, not flooded
  };
  try {
    await decodeRange(clip, {
      signal,
      onFrame: async f => {
        const i = idx.get(f.timestamp);
        if (i === undefined) { f.close(); return; }
        if (flying.length >= FLY) await sendOldest();
        const pb = ring[slot]; slot = (slot + 1) % FLY;
        const info = frameInfo(clip, f); evHdr = info.hdr;
        flying.push({ i, pb, fence: ds.grabAsync(f, info, pb) });
        f.close();
        while (flying.length && ds.fenceDone(flying[0].fence)) await sendOldest();
        if (performance.now() - last > 120) { last = performance.now(); onProgress(done / N); if (chan.inline) await tick(); }
      },
    });
    while (flying.length) await sendOldest();
    await waitFor(() => done >= sent);
    if (!(signal && signal.aborted)) {
      onProgress(1);
      try { band = await chan.fit(Float64Array.from(clip.times)); } catch (e) { console.warn('flicker stripes: fit failed', e); band = null; }
    }
  } finally { ds.dispose(); chan.close(); }
  if (signal && signal.aborted) return null;
  // any frame the decoder never produced: hold previous camera
  for (let i = 0; i < N; i++) if (!C[i]) { C[i] = i ? C[i - 1].slice() : [1, 0, 0, 0]; ok[i] = 0; }
  // camera over blurred / lost frames is interpolated between the good frames either side
  return { C: fillGaps(C, ok, clip.times), ok, sharp, inliers: inl, w, h, band, glow, frm, ev, evHdr };
}

// Output timeline: which source frame feeds each output tick.
// ticks: [frameIndex, tsUs, u]; u > 0 means "u of the way from frameIndex to the next frame" (in-between frame).
// opts.interp: create in-between frames for parts slowed below the source frame rate.
// opts.joins { n, fadeIn, fadeOut, rn } (soft joins, frames): see applyJoins. Without it, mix and overlaps are null.
// passes: null, or with replays (core.js withReplays) [{ from, to, replay }], the runs of ticks that read the clip
// forwards: a replay goes back to frames that have already been by, so it's decoded again as a pass of its own.
export function buildTimeline(clip, segments, speed, fps, opts = {}) {
  const ticks = [], T = clip.times, ranges = [];
  let outT = 0, j = 0, interpCount = 0;
  for (const seg of segments) {
    ranges.push(ticks.length);
    const sp = seg.speed != null ? seg.speed : speed;
    const len = (seg.end - seg.start) / sp;
    let first = frameAt(T, seg.start); if (T[first] < seg.start - 1e-4 && first < T.length - 1) first++;
    let lastF = frameAt(T, seg.end); if (T[lastF] > seg.end + 1e-4 && lastF > 0) lastF--;
    const interp = opts.interp && sp < 0.999 && !seg.freeze;   // a freeze shows its one frame, no in-betweens
    if (seg.conform) {   // every frame once (core.js conformSegments): each real frame in turn, at the output rate
      // parts are [start, end): a frame exactly at the end belongs to whatever comes next (else a split shows it twice)
      const lastC = T[lastF] >= seg.end - 1e-4 && lastF > first ? lastF - 1 : lastF;
      for (let fi = first; fi <= lastC; fi++) { ticks.push([fi, Math.round(j * 1e6 / fps), 0]); j++; }
      outT += len;
      continue;
    }
    while (j / fps < outT + len - 1e-6) {
      const src = seg.start + (j / fps - outT) * sp;
      let fi, u = 0;
      if (interp) {
        fi = frameAt(T, src); if (T[fi] > src && fi > 0) fi--;
        fi = Math.min(Math.max(fi, first), lastF);
        if (fi < lastF) {
          u = (src - T[fi]) / Math.max(1e-6, T[fi + 1] - T[fi]);
          if (u < 0.03) u = 0; else if (u > 0.97) { fi++; u = 0; }
          u = Math.min(Math.max(u, 0), 1);
        }
      } else if (seg.freeze) {
        fi = first;   // a freeze: its one frame all the way through (nearest-frame would show the next one in its second half)
      } else {
        fi = Math.min(Math.max(frameAt(T, src), first), lastF);
      }
      if (u > 0) interpCount++;
      ticks.push([fi, Math.round(j * 1e6 / fps), u]);
      j++;
    }
    outT += len;
  }
  ranges.push(ticks.length);
  let passes = null;
  if (segments.some(s => s.replay)) {
    passes = []; let id = null;
    segments.forEach((s, i) => {
      if (ranges[i + 1] === ranges[i]) return;
      if (!passes.length || (s.replay || 0) !== id) { passes.push({ from: ranges[i], to: ranges[i + 1], replay: !!s.replay }); id = s.replay || 0; }
      else passes[passes.length - 1].to = ranges[i + 1];
    });
  }
  if (!opts.joins || !ticks.length) return { ticks, duration: outT, interpCount, mix: null, overlaps: null, passes };
  const jn = applyJoins(ticks, ranges, segments, T, fps, opts.joins);
  return { ticks, duration: Math.max(0, outT - jn.cut / fps), interpCount, mix: jn.mix, overlaps: jn.overlaps, passes };
}

// Soft joins. Where one part ends and the next starts somewhere else in the clip (a cut, not a split or a freeze), the
// last n frames of the first part dissolve into the first n of the next: those last n are drawn and kept (no output
// time of their own: their timestamp becomes negative, -1, -2, …), then mixed under the next part's first n
// (js/gpu.js keepFinished / mixFinished). Each part keeps at least one frame of its own. The first fadeIn output frames
// fade up from black and the last fadeOut fade down to it. J.rn: the same dissolve into and out of a slow-motion replay,
// with or without soft joins. Changes the ticks' timestamps in place; returns
// { mix: Map(ts → { keep } | { mix, w } and/or { g }), overlaps: frames each part loses at its end, cut: frames in all }.
export function applyJoins(ticks, ranges, segments, T, fps, J) {
  const S = segments.length, x = new Array(ticks.length).fill(null), overlaps = new Array(S).fill(0), head = new Array(S).fill(0);
  const dt = T.length > 1 ? (T[T.length - 1] - T[0]) / (T.length - 1) : 1 / 30;
  for (let i = 0; i + 1 < S; i++) {
    const a = segments[i], b = segments[i + 1], rj = (a.replay || 0) !== (b.replay || 0), want = (rj ? J.rn : J.n) || 0;
    if (!(want > 0) || (!rj && (a.freeze || b.freeze || b.start - a.end < 1.5 * dt))) continue;
    const nA = ranges[i + 1] - ranges[i], nB = ranges[i + 2] - ranges[i + 1];
    const n = Math.min(want, nA - head[i] - 1, nB - 1);
    if (n < 1) continue;
    for (let q = 0; q < n; q++) {
      const u = (q + 1) / (n + 1);
      x[ranges[i + 1] - n + q] = { keep: q };
      x[ranges[i + 1] + q] = { mix: q, w: u * u * (3 - 2 * u) };
    }
    overlaps[i] = n; head[i + 1] = n;
  }
  const mix = new Map(), out = [];
  let j = 0, kept = 0;
  for (let i = 0; i < ticks.length; i++) {
    if (x[i] && x[i].keep != null) { ticks[i][1] = -(++kept); mix.set(ticks[i][1], x[i]); continue; }
    ticks[i][1] = Math.round(j * 1e6 / fps); j++; out.push(i);
  }
  const fi = Math.min(J.fadeIn || 0, out.length), fo = Math.min(J.fadeOut || 0, out.length);
  for (let q = 0; q < out.length; q++) {
    let g = 1;
    if (q < fi) g = Math.min(g, ((q + 1) / (fi + 1)) ** 2);
    if (q >= out.length - fo) g = Math.min(g, ((out.length - q) / (fo + 1)) ** 2);
    const i = out[q];
    if (g < 1) x[i] = { ...(x[i] || {}), g };
    if (x[i]) mix.set(ticks[i][1], x[i]);
  }
  return { mix, overlaps, cut: kept };
}

const AVC = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002A', 'avc1.640028', 'avc1.4D0028', 'avc1.42E028'];
// HEVC (H.265) Main profile, highest level first. Only ever used in hardware, only when asked for (plan.codec 'hevc').
const HEVC = ['hvc1.1.6.L153.B0', 'hvc1.1.6.L156.B0', 'hvc1.1.6.L183.B0', 'hvc1.1.6.L150.B0', 'hvc1.1.6.L123.B0'];
const VP9 = ['vp09.00.51.08', 'vp09.00.41.08', 'vp09.00.10.08'];
// The phone's video chip first: a software encoder is many times slower at 4K. Only if no H.264/VP9 setting works in
// hardware do we let the browser fall back to software (still H.264 first).
// bitrateMode 'constant' (strict size control) is tried first on each kind of encoder when asked for; the phone's
// usual 'variable' mode overshoots the size it is given (4K60: ~100 Mbps for 80 asked).
// prefer 'hevc': the phone's hardware HEVC encoder first (on Brendan's S25 Ultra it is ~10% faster than H.264 at 4K,
// and the browser-converts route is encoder-bound); without one, the usual H.264 search.
async function pickEncoder(w, h, fps, bitrate, bitrateMode = null, prefer = 'avc') {
  const tryCfg = async (codec, hw, mode) => {
    const cfg = { codec, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality' };
    if (mode) cfg.bitrateMode = mode;
    if (codec.startsWith('avc')) cfg.avc = { format: 'avc' };
    if (codec.startsWith('hvc')) cfg.hevc = { format: 'hevc' };
    if (hw) cfg.hardwareAcceleration = 'prefer-hardware';
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) { delete cfg.hardwareAcceleration; return cfg; } } catch (e) { /* next */ }
    return null;
  };
  // (configured without the hint: the browser still picks the hardware it just confirmed, and can fall back to
  // software instead of failing if the chip is taken away mid-export)
  if (prefer === 'hevc') {
    for (const mode of bitrateMode && bitrateMode !== 'variable' ? [bitrateMode, null] : [null]) {
      for (const codec of HEVC) { const cfg = await tryCfg(codec, true, mode); if (cfg) return { cfg, mux: 'hevc', hw: true, bitrateMode: mode || 'variable' }; }
    }
  }
  for (const hw of [true, false]) {
    for (const mode of bitrateMode && bitrateMode !== 'variable' ? [bitrateMode, null] : [null]) {
      for (const codec of AVC) { const cfg = await tryCfg(codec, hw, mode); if (cfg) return { cfg, mux: 'avc', hw, bitrateMode: mode || 'variable' }; }
      for (const codec of VP9) { const cfg = await tryCfg(codec, hw, mode); if (cfg) return { cfg, mux: 'vp9', hw, bitrateMode: mode || 'variable' }; }
    }
  }
  throw new Error(`No video encoder available for ${w}×${h}. Try a lower export resolution.`);
}

// Does this phone have a hardware HEVC encoder for a w×h @ fps export? (cached; for the export sheet's HEVC option)
const hevcSeen = new Map();
export function hevcHardware(w, h, fps) {
  const key = `${w}x${h}@${fps}`;
  if (!hevcSeen.has(key)) hevcSeen.set(key, (async () => {
    if (typeof VideoEncoder === 'undefined') return false;
    for (const codec of HEVC) {
      try { if ((await VideoEncoder.isConfigSupported({ codec, width: w, height: h, bitrate: 20e6, framerate: fps, hardwareAcceleration: 'prefer-hardware', hevc: { format: 'hevc' } })).supported) return true; } catch (e) { /* next */ }
    }
    return false;
  })());
  return hevcSeen.get(key);
}

// What this phone's encoders could do for a w×h @ fps export (for the speed report; nothing is encoded):
// hardware HEVC (H.265, smaller files), strict size control on the H.264 hardware encoder, AAC sound.
export async function probeCaps(w, h, fps) {
  const ok = async (Enc, cfg) => { try { return !!(await Enc.isConfigSupported(cfg)).supported; } catch (e) { return false; } };
  const base = { width: w, height: h, framerate: fps, bitrate: 40e6, latencyMode: 'quality' };
  const out = { hevc: 'no', hevcCodec: null, strictSize: false, aac: false, opus: false };
  // Main profile; level 5.1 covers 4K60, then higher/lower levels
  search: for (const hw of ['prefer-hardware', 'prefer-software']) {
    for (const codec of ['hvc1.1.6.L153.B0', 'hvc1.1.6.L156.B0', 'hvc1.1.6.L183.B0', 'hvc1.1.6.L150.B0', 'hvc1.1.6.L123.B0']) {
      if (await ok(VideoEncoder, { ...base, codec, hardwareAcceleration: hw })) { out.hevc = hw === 'prefer-hardware' ? 'hw' : 'sw'; out.hevcCodec = codec; break search; }
    }
  }
  for (const codec of AVC) if (await ok(VideoEncoder, { ...base, codec, avc: { format: 'avc' }, hardwareAcceleration: 'prefer-hardware', bitrateMode: 'constant' })) { out.strictSize = true; break; }
  if (typeof AudioEncoder !== 'undefined') {
    out.aac = await ok(AudioEncoder, { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 });
    out.opus = await ok(AudioEncoder, { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 160000 });
  }
  return out;
}

// The MP4 as it is written. The first few hundred KB (file header + room reserved for the index, so the finished
// file starts playing straight away) stay in memory to be filled in at the end; everything after is handed to the
// browser as Blob parts, which it can keep on disk instead of in the page's memory. Nothing is copied at the end.
class MP4Sink {
  constructor() { this.head = new Uint8Array(0); this.headLen = -1; this.end = 0; this.parts = []; this.buf = []; this.bufBytes = 0; }
  write(data, pos) {
    const n = data.byteLength;
    if (this.headLen < 0) {
      if (pos + n > this.head.length) { const h = new Uint8Array(pos + n); h.set(this.head); this.head = h; }
      this.head.set(data, pos); this.end = Math.max(this.end, pos + n); return;
    }
    if (pos + n <= this.headLen) { this.head.set(data, pos); return; }
    if (pos !== this.end) throw new Error(`MP4 writer: unexpected write at ${pos} (file is ${this.end} bytes)`);
    this.buf.push(data); this.bufBytes += n; this.end += n;
    if (this.bufBytes >= 32 << 20) this.spill();
  }
  freezeHead() { this.headLen = this.end; }
  spill() { if (this.buf.length) { this.parts.push(new Blob(this.buf)); this.buf = []; this.bufBytes = 0; } }
  blob(type) { this.spill(); return new Blob([this.head, ...this.parts], { type }); }
}

// Motion fields for in-between frames and Extra clean, worked out on background threads (several at once) while
// this thread keeps decoding, drawing and encoding. Falls back to working them out here.
class MotionPool {
  constructor(w, h, n) {
    this.w = w; this.h = h; this.jobs = new Map(); this.id = 0; this.workers = []; this.failed = null;
    for (let i = 0; i < n; i++) {
      let wk = null;
      try { wk = new Worker(new URL('./motion-worker.js', import.meta.url), { type: 'module' }); } catch (e) { break; }
      const slot = { wk, busy: 0 };
      wk.onmessage = e => {
        const m = e.data; if (m.type !== 'flow') return;
        const job = this.jobs.get(m.id); if (!job) return;
        this.jobs.delete(m.id); slot.busy--;
        if (m.error) job.rej(new Error(m.error)); else job.res(m);
      };
      wk.onerror = e => { this.failed = (e && e.message) || 'motion worker crashed'; for (const j of this.jobs.values()) j.rej(new Error(this.failed)); this.jobs.clear(); };
      this.workers.push(slot);
    }
  }
  // a, b: RGBA rows (ArrayBuffer) of the two frames' small greyscale copies
  flow(a, b) {
    if (!this.workers.length || this.failed) return this.inline(a, b);
    const slot = this.workers.reduce((x, y) => (y.busy < x.busy ? y : x));
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.jobs.set(id, { res, rej }); slot.busy++;
      slot.wk.postMessage({ type: 'flow', id, w: this.w, h: this.h, a, b });
    }).catch(e => { if (this.failed) return this.inline(a, b); throw e; });   // worker couldn't start or died: do it here
  }
  async inline(a, b) {
    await yieldNow();
    const { w, h } = this, g = buf => { const px = new Uint8Array(buf), out = new Float32Array(w * h); for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = px[i]; return out; };
    const pa = buildPyramid(g(a), w, h, 4), pb = buildPyramid(g(b), w, h, 4);
    const F = denseFlow(null, null, w, h, { pyrA: pa, pyrB: pb, guess: globalShift(pa, pb) });
    return { gw: F.gw, gh: F.gh, fx: F.fx, fy: F.fy, bx: F.bx, by: F.by, validFrac: F.validFrac, sharpA: frameSharpness(pa[0].d, w, h), sharpB: frameSharpness(pb[0].d, w, h) };
  }
  close() { for (const s of this.workers) s.wk.terminate(); this.workers = []; }
}

// Sound (cleaned, or the clip's own, decoded) → encoded chunks for the export: the kept parts back to back, as long
// as each part plays (a slowed part is silent: its sound can't be slowed without sounding wrong), 5 ms fades at
// each join so cuts don't click (0.2 s into and out of a slow-motion replay, which is silent). AAC if the phone has an
// encoder for it, otherwise Opus. Returns null if neither is available, or if every part is slowed (no sound to keep).
export async function encodeSound(snd, segments, speed = 1) {
  const { chans, sr } = snd, nch = chans.length, have = chans[0].length;
  let cfg = null, mux = null;
  for (const [codec, m, br] of [['mp4a.40.2', 'aac', nch > 1 ? 192000 : 128000], ['opus', 'opus', nch > 1 ? 160000 : 96000]]) {
    const c = { codec, sampleRate: sr, numberOfChannels: nch, bitrate: br };
    try { if ((await AudioEncoder.isConfigSupported(c)).supported) { cfg = c; mux = m; break; } } catch (e) { /* try the next */ }
  }
  if (!cfg) return null;
  // each part: n samples of output; from the clip at a (normal speed), or silence (slowed or sped up)
  const pieces = [], replays = segments.some(s => s.replay);   // (with replays the parts come in playing order, which isn't clip order)
  for (const sg of replays ? segments : segments.slice().sort((x, y) => x.start - y.start)) {
    const sp = sg.speed != null ? sg.speed : speed;
    const n = Math.round((sg.end - sg.start) / sp * sr);
    if (n <= 0) continue;
    pieces.push(Math.abs(sp - 1) < 1e-6 ? { a: Math.max(0, Math.round(sg.start * sr)), n } : { a: -1, n, still: !!sg.freeze, replay: !!sg.replay });
  }
  if (!pieces.some(q => q.a >= 0)) return null;
  const fade = pieces.length > 1 ? Math.round(0.005 * sr) : 0, slow = Math.round(0.2 * sr);
  pieces.forEach((q, i) => {
    const near = d => { let j = i + d; while (pieces[j] && pieces[j].still) j += d; return !!(pieces[j] && pieces[j].replay); };
    const long = Math.max(1, Math.min(slow, q.n >> 1));
    q.fi = replays && near(-1) ? long : fade; q.fo = replays && near(1) ? long : fade;
  });
  const chunks = []; let meta = null, err = null;
  const enc = new AudioEncoder({ output: (ch, md) => { chunks.push(ch); if (!meta && md && md.decoderConfig) meta = md; }, error: e => { err = e; } });
  enc.configure(cfg);
  const FR = 4096, data = new Float32Array(FR * nch);
  let o = 0;
  for (const { a, n: len, fi, fo } of pieces) {
    for (let i = 0; i < len; i += FR) {
      const n = Math.min(FR, len - i), d = n === FR ? data : new Float32Array(n * nch);
      d.fill(0);
      if (a >= 0) for (let c = 0; c < nch; c++) {
        const from = a + i, m = Math.max(0, Math.min(n, have - from));   // past the end of the clip's sound: silence
        if (m > 0) d.set(chans[c].subarray(from, from + m), c * n);
        if (fade) for (let k = 0; k < n; k++) { const p = i + k, q = len - 1 - (i + k); if (p < fi || q < fo) d[c * n + k] *= Math.min(p / fi, q / fo, 1); }
      }
      const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: nch, timestamp: Math.round((o + i) * 1e6 / sr), data: d });
      enc.encode(ad); ad.close();
      if (enc.encodeQueueSize > 16) await new Promise(r => enc.addEventListener('dequeue', r, { once: true }));
      if (err) throw err;
    }
    o += len;
  }
  await enc.flush(); enc.close();
  if (err) throw err;
  if (!chunks.length || !meta) return null;
  const shift = Math.min(0, ...chunks.map(c => c.timestamp));   // never hand the muxer a negative time
  if (shift < 0) for (let i = 0; i < chunks.length; i++) { const c = chunks[i], buf = new Uint8Array(c.byteLength); c.copyTo(buf); chunks[i] = new EncodedAudioChunk({ type: c.type, timestamp: c.timestamp - shift, duration: c.duration, data: buf }); }
  return { chunks, meta, mux, nch, sr, codec: cfg.codec };
}

/**
 * plan: { segments, speed, fps, outW, outH, M (Float64Array N*4), look, audio (bool),
 *         sound ({ chans, sr }: cleaned sound for the whole clip, replaces the original sound when set),
 *         interp, denoise, focus ('build' | 'full' | null), C (camera per frame, needed for focus) }
 * returns { blob, codec, frames, hasAudio, ... }
 *
 * How a render flows (everything overlaps; nothing waits for anything it doesn't need):
 *   file → decoder (kept fed continuously) → frame uploaded to the GPU once → [small grey copy read back without
 *   waiting → motion worked out on background threads] → [Extra clean / focus build-up on the GPU] → stabilise,
 *   sharpen, grade on the GPU → converted to the encoder's own format on the GPU → read back without waiting
 *   (a few frames in flight) → hardware encoder → MP4 written as it goes.
 */
export async function exportClip(clip, plan, opts = {}) {
  // the page frozen for 50 ms or more at a time (garbage collection, big copies, other work on the page)
  const long = { n: 0, ms: 0 };
  let obs = null;
  try {
    if (typeof PerformanceObserver !== 'undefined' && (PerformanceObserver.supportedEntryTypes || []).includes('longtask')) {
      obs = new PerformanceObserver(l => { for (const e of l.getEntries()) { long.n++; long.ms += e.duration; } });
      obs.observe({ type: 'longtask' });
    }
  } catch (e) { obs = null; }
  const withLong = r => { if (r && r.timing && r.timing.clock) Object.assign(r.timing.clock.side, { longTasks: long.n, longTaskMs: long.ms }); return r; };
  const run = async (p, route) => {
    try { return await exportOnce(clip, p, opts, route); }
    catch (e) {
      if (e && e.retryAvc && p.codec === 'hevc') {
        console.warn('export: HEVC failed at the start, making it in H.264 instead', e);
        const r = await run({ ...p, codec: 'avc' }, route);
        if (r) r.codecFallback = String(e.message || e);
        return r;
      }
      // If a phone's encoder rejects the GPU route's frames at the start, render again the browser-converts way.
      if (e && e.retryCanvas && route !== 'canvas') {
        console.warn('export: GPU frame route failed at the start, using the canvas route instead', e);
        return run(p, 'canvas');
      }
      throw e;
    }
  };
  try { return withLong(await run(plan, null)); }
  finally { if (obs) obs.disconnect(); }
}

async function exportOnce(clip, plan, { onProgress = () => {}, signal } = {}, route = null) {
  const { outW, outH, fps } = plan;
  const { ticks, duration, interpCount, mix, overlaps, passes } = buildTimeline(clip, plan.segments, plan.speed, fps, { interp: plan.interp, joins: plan.joins });
  if (!ticks.length) throw new Error('Nothing to export — all segments are empty.');
  // frames that reach the video (soft joins: a dissolve's outgoing frames are only kept to mix under the next part)
  const outCount = mix ? ticks.reduce((n, t) => n + (t[1] >= 0 ? 1 : 0), 0) : ticks.length;
  // the sound follows the picture: where a part dissolves into the next, its sound stops as the next part begins
  const soundSegs = overlaps ? plan.segments.map((sg, i) => (overlaps[i] ? { ...sg, end: sg.end - overlaps[i] / fps * (sg.speed != null ? sg.speed : plan.speed) } : sg)) : plan.segments;
  let byFrame;   // of the pass being drawn: frame index → { whole: [ts], between: [[ts, u]] }
  const mapFrames = list => {
    byFrame = new Map();
    for (const [fi, ts, u] of list) {
      if (!byFrame.has(fi)) byFrame.set(fi, { whole: [], between: [] });
      if (u > 0) byFrame.get(fi).between.push([ts, u]); else byFrame.get(fi).whole.push(ts);
    }
  };
  mapFrames(ticks);
  const betweens = k => { const b = byFrame.get(k); return b && b.between.length ? b.between : null; };
  // ~0.22 bits per pixel, at most 80 Mbps (or the destination's own ceiling, e.g. Reddit, which shrinks everything anyway)
  const cap = plan.maxBitrate || 80e6;
  const bitrate = Math.min(cap, Math.max(Math.min(6e6, cap), Math.round(outW * outH * fps * 0.22)));
  // strict size control (constant bitrate) by default: on an S25 Ultra it is as fast as the usual variable mode and
  // lands near the size asked for (88 vs 80 Mbps at 4K60), where variable overshot by 27–64% (bench, 12 Dec 2026)
  const enc = await pickEncoder(outW, outH, fps, bitrate, plan.bitrateMode || 'constant', plan.codec === 'hevc' ? 'hevc' : 'avc');
  const tStart = activeNow();
  const T = { upload: 0, render: 0, outWait: 0, encWait: 0, flowWait: 0, srcWait: 0, aheadWait: 0, analysis: 0 };
  // SW: every moment of the export in exactly one bucket (they add up to the total); T: the older overlapping timers
  const SW = new Stopwatch(activeNow);
  SW.to('sound');

  // ── sound: read (or clean and encode) up front, it's small, so it can be written alongside the video as it goes ──
  const A = clip.audio;
  const allNormal = plan.segments.every(sg => Math.abs((sg.speed != null ? sg.speed : plan.speed) - 1) < 1e-6);
  let cleanEnc = null, soundNote = null, slowSilent = false;
  const cleaned = !!(plan.sound && plan.sound.chans);
  if (plan.audio && A && (cleaned || !allNormal)) {
    // cleaned sound, or parts at other speeds (their sound is left out, the rest kept): the sound is encoded afresh
    try {
      const pcm = cleaned ? plan.sound : await decodeAudio(clip, { signal });
      if (pcm) cleanEnc = await encodeSound(pcm, soundSegs, plan.speed);
    } catch (e) { console.warn('export sound: encoding failed', e); }
    if (cleanEnc && !allNormal) slowSilent = true;
    if (!cleanEnc && cleaned && allNormal) soundNote = 'this phone couldn\'t encode the cleaned sound, so the original sound is used';
    else if (!cleanEnc && !allNormal && plan.segments.some(sg => Math.abs((sg.speed != null ? sg.speed : plan.speed) - 1) < 1e-6))
      soundNote = 'this phone couldn\'t make a sound track around the slowed or frozen parts, so the video is silent';
  }
  const withAudio = !!(plan.audio && (cleanEnc || (allNormal && A && A.description)));
  const audioQ = cleanEnc ? cleanEnc.chunks.map(c => ({ chunk: c, ts: c.timestamp })) : [];
  if (withAudio && !cleanEnc) {
    let outT = 0;
    const want = [];
    for (const seg of soundSegs) {
      const s0 = seg.start * 1e6, s1 = seg.end * 1e6;
      let lastTs = -1;
      for (const s of A.samples) {
        if (s.ts < s0 || s.ts + s.dur > s1) continue;
        const ts = Math.round(outT * 1e6 + (s.ts - s0));
        if (ts <= lastTs) continue;
        want.push(s); audioQ.push({ data: null, ts, dur: s.dur }); lastTs = ts;
      }
      outT += seg.end - seg.start;
    }
    // sound sits in runs of back-to-back samples between the video: one read per run, not a big window per sample
    const areader = new WindowReader(clip.file, 0, clip.original);
    for (let i = 0; i < want.length;) {
      let j = i + 1, end = want[i].offset + want[i].size;
      while (j < want.length && want[j].offset === end && end - want[i].offset < (4 << 20)) { end += want[j].size; j++; }
      const run = (await areader.read(want[i].offset, end - want[i].offset)).slice();
      for (let k = i, o = 0; k < j; o += want[k].size, k++) audioQ[k].data = run.subarray(o, o + want[k].size);
      i = j;
    }
  }
  SW.to('setup');
  const lookFor = typeof plan.look === 'function' ? plan.look : () => plan.look;
  const sink = new MP4Sink();
  const muxer = new Mp4Muxer.Muxer({
    target: new Mp4Muxer.StreamTarget({ onData: (data, pos) => sink.write(data, pos) }),
    video: { codec: enc.mux, width: outW, height: outH, frameRate: fps },
    audio: withAudio ? (cleanEnc ? { codec: cleanEnc.mux, numberOfChannels: cleanEnc.nch, sampleRate: cleanEnc.sr } : { codec: 'aac', numberOfChannels: A.channels, sampleRate: A.sampleRate }) : undefined,
    fastStart: { expectedVideoChunks: outCount, expectedAudioChunks: audioQ.length },
    firstTimestampBehavior: 'cross-track-offset',
  });
  sink.freezeHead();
  let audioNext = 0, audioMeta = !withAudio ? null : cleanEnc ? cleanEnc.meta : { decoderConfig: { codec: A.codec, sampleRate: A.sampleRate, numberOfChannels: A.channels, description: A.description } };
  const addAudioUpTo = us => {
    while (audioNext < audioQ.length && audioQ[audioNext].ts <= us) {
      const a = audioQ[audioNext++];
      if (a.chunk) muxer.addAudioChunk(a.chunk, audioMeta, a.ts); else muxer.addAudioChunkRaw(a.data, 'key', a.ts, a.dur, audioMeta);
      audioMeta = undefined; a.data = a.chunk = null;
    }
  };

  // ── encoder ──
  let encErr = null, encWake = null, encoder = null, emitted = 0, encoded = 0;
  let encOut = 0, encDesc = null, encFresh = false, encRebuilt = 0, decRebuilt = 0;
  const encPoke = () => { if (encWake) { const w = encWake; encWake = null; w(); } };
  const descOf = m => {
    const d = m && m.decoderConfig && m.decoderConfig.description;
    return !d ? null : d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  };
  const sameBytes = (a, b) => a.length === b.length && a.every((v, k) => v === b[k]);
  // Opened just before the first frame is encoded: an encoder left idle for minutes (the first pass of focus
  // build-up "sharp from the start" reads the whole clip without encoding) gets reclaimed by the browser.
  const openEncoder = () => {
    const mine = encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (encoder !== mine) return;
        // a replacement encoder must describe its video exactly as the first did, or the file can't hold both
        const d = descOf(meta);
        if (d && !encDesc) encDesc = d.slice();
        else if (d && !sameBytes(encDesc, d)) {
          if (!encErr) encErr = Object.assign(new Error('The phone\'s replacement video encoder set itself up differently from the first one, so the video couldn\'t be continued'), { mismatch: true });
          encPoke(); return;
        }
        encOut++;
        // the file writer refusing a frame (e.g. frames out of order) ends the export cleanly, not as a stray error
        try { SW.sync('mux', () => { muxer.addVideoChunk(chunk, meta); addAudioUpTo(chunk.timestamp); }); }
        catch (e) { if (!encErr) encErr = e && typeof e === 'object' ? Object.assign(e, { muxFail: true }) : new Error(String(e)); encPoke(); }
      },
      error: e => { if (encoder !== mine) return; encErr = e; encPoke(); },
    });
    encoder.addEventListener('dequeue', () => { if (encoder === mine) encPoke(); });
    encoder.configure(enc.cfg);
  };
  const closeEncoder = () => { if (encoder && encoder.state !== 'closed') encoder.close(); };
  // The phone took the encoder back (MacroCut was off screen) after it had finished every frame given to it:
  // nothing is lost, so a new one can carry on from the next frame, starting with a key frame.
  const canReopen = () => !!encErr && reclaimed(encErr) && !encErr.mismatch && encOut === encoded && encRebuilt < 3 && !(signal && signal.aborted);
  const reopenEncoder = async () => {
    encRebuilt++;
    console.warn(`video encoder was taken back by the phone after ${encoded} frames; starting a new one (${encRebuilt})`);
    closeEncoder();
    await whenVisible(signal);   // off screen, a new encoder would just be taken away again
    encErr = null; openEncoder(); encFresh = true;
  };
  const ENCQ = 5;   // frames waiting inside the encoder: enough to keep it busy, not so many they pile up in memory
  const encodeFrame = async (vf, key) => {
    if (canReopen()) await reopenEncoder();
    const w0 = activeNow(), was = SW.to('encodeWait');
    while (encoder.encodeQueueSize > ENCQ && !encErr) {
      if (activeNow() - w0 > 20000) { vf.close(); SW.to(was); throw new Error('The video encoder stopped responding'); }
      await new Promise(r => { encWake = r; setTimeout(r, 50); });
    }
    SW.to(was);
    T.encWait += activeNow() - w0;
    if (canReopen()) await reopenEncoder();
    if (encErr) { vf.close(); throw encErr; }
    SW.sync('encode', () => { encoder.encode(vf, { keyFrame: key || encFresh }); encFresh = false; vf.close(); });
    encoded++;
  };
  // A graphics chip reset (phones do this to pages off screen) leaves nothing to read back: stop rather than
  // write blank frames into the video.
  const gpuLost = () => Object.assign(new Error('The phone reset the graphics chip while MacroCut was off screen'), { gpuLost: true });

  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(outW, outH) : Object.assign(document.createElement('canvas'), { width: outW, height: outH });
  const R = new (plan.Renderer || Renderer)(canvas);   // plan.Renderer: bench.html times another renderer
  R.setSize(outW, outH);

  // ── finished frames → encoder. Normally as I420 straight from the GPU, a few frames in flight; the older
  // canvas route (the browser converts and reads back each frame itself, waiting for the GPU) is the fallback. ──
  let yuvOut = false;
  try {
    const mode = route || plan.route || (() => { try { return localStorage.getItem('macrocut.out'); } catch (e) { return null; } })();
    if (mode !== 'canvas') { new VideoFrame(new Uint8Array(16 * 16 * 3 / 2), { format: 'I420', codedWidth: 16, codedHeight: 16, timestamp: 0 }).close(); yuvOut = true; }
  } catch (e) { yuvOut = false; }
  const Y = yuvOut ? R.useYuvOutput(true) : null;
  const OUTQ = Math.max(1, Math.min(8, plan.outq || 3)), slots = [], inflight = [];   // plan.outq: bench.html tries others
  if (Y) for (let i = 0; i < OUTQ; i++) slots.push({ pb: R.makePackBuffer(Y.bytes), buf: new Uint8Array(Y.bytes), fence: null, ts: 0, key: false });
  let slotI = 0;
  const keyEvery = Math.max(1, Math.round(fps * 2));
  const yuvInit = Y && {
    format: 'I420', codedWidth: outW, codedHeight: outH, duration: Math.round(1e6 / fps),
    layout: [{ offset: 0, stride: Y.S }, { offset: Y.S * outH, stride: Y.S / 2 }, { offset: Y.S * (outH + Y.Q), stride: Y.S / 2 }],
    colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: false },   // as the browser tags its own conversion
  };
  const finishOldest = async () => {
    const s = inflight.shift();
    const w0 = activeNow(); await SW.wait('gpuWait', R.waitFence(s.fence)); s.fence = null; T.outWait += activeNow() - w0;
    if (R.gl.isContextLost()) throw gpuLost();
    SW.sync('readback', () => R.collect(s.pb, s.buf));
    try { await encodeFrame(SW.sync('wrap', () => new VideoFrame(s.buf, { ...yuvInit, timestamp: s.ts })), s.key); }
    catch (e) { if (e && typeof e === 'object') e.fromYuv = true; throw e; }
  };
  const emit = async ts => {
    if (!encoder) openEncoder();
    const key = emitted % keyEvery === 0; emitted++;
    if (R.gl.isContextLost()) throw gpuLost();
    if (!Y) { await encodeFrame(SW.sync('canvasFrame', () => new VideoFrame(canvas, { timestamp: ts, duration: Math.round(1e6 / fps) })), key); return; }
    if (inflight.length >= OUTQ) await finishOldest();
    const s = slots[slotI]; slotI = (slotI + 1) % OUTQ;
    s.fence = SW.sync('convert', () => R.readYuvAsync(s.pb)); s.ts = ts; s.key = key;
    inflight.push(s);
    while (inflight.length && R.fenceDone(inflight[0].fence)) await finishOldest();
  };
  const flushOut = async () => { while (inflight.length) await finishOldest(); };

  // every source frame the export reads (whole frames + the second frame of each in-between pair)
  const framesOf = list => { const s = new Set(); for (const [fi, , u] of list) { s.add(fi); if (u > 0) s.add(fi + 1); } return s; };
  let usedFrames = framesOf(ticks);
  // ── Focus build-up: parts that have been sharp stay sharp while they haven't moved (js/focus.js) ──
  let fb = null;
  if (plan.focus && plan.C && plan.C.length === clip.times.length) {
    try {
      const frames = [...(passes ? framesOf(passes.filter(p => !p.replay).flatMap(p => ticks.slice(p.from, p.to))) : usedFrames)].sort((a, b) => a - b), m0 = plan.M.subarray(4 * frames[0], 4 * frames[0] + 4);
      fb = new FocusBuild(R, plan.C, clip.times, { frames, mode: plan.focus, dispW: clip.dispW, dispH: clip.dispH, srcPerOut: Math.hypot(m0[0], m0[1]) * clip.dispH / outH, outH });
    } catch (e) { R.dispose(); throw e; }
  }
  const twoPass = !!(fb && fb.mode === 'full');
  let dry = false, readCount = 0;   // dry = first pass of "sharp from the start": build the canvases, show nothing
  let again = false;   // drawing a slow-motion replay: as filmed, focus build-up neither shows there nor learns from it
  const readTotal = Math.max(1, usedFrames.size);
  const fo = (k, u = 0, k2 = k) => (fb && !dry && !again ? fb.overlay(k, u, k2) : null);
  let fromUs = Math.round(plan.segments[0].start * 1e6) - 1, toUs = Math.round(plan.segments[plan.segments.length - 1].end * 1e6) + 1;
  const tsIndex = new Map();
  clip.times.forEach((t, i) => tsIndex.set(Math.round(t * 1e6), i));
  let last = performance.now(), salvaged = null;
  const progress = () => (dry ? 0.45 * readCount / readTotal : (twoPass ? 0.45 : 0) + (twoPass ? 0.55 : 1) * emitted / outCount);
  // main: called by the main line (its wait is timed as 'page'); callbacks just yield
  const maybeProgress = async (main = false) => {
    if (performance.now() - last > 150) {
      last = performance.now(); SW.sync('page', () => onProgress(progress()));
      await (main ? SW.wait('page', yieldNow()) : yieldNow());
    }
  };
  // draw one output frame and encode it (nothing on the first, "dry" pass of focus build-up)
  // soft joins (mix): a dissolve's outgoing frame is drawn and kept, not encoded; the incoming one is mixed over it
  const show = async (m, look, opts, ts) => {
    if (dry) return;
    const r0 = activeNow(), x = mix && mix.get(ts);
    SW.sync('draw', () => R.render(m, look, plan.black || plan.bars ? { ...opts, black: !!plan.black, bars: plan.bars } : opts));
    if (x) {
      if (x.keep != null) { SW.sync('draw', () => R.keepFinished(x.keep)); T.render += activeNow() - r0; return; }
      SW.sync('draw', () => R.mixFinished(x.mix != null ? x.mix : -1, x.w != null ? x.w : 1, x.g != null ? x.g : 1));
    }
    T.render += activeNow() - r0; await emit(ts);
  };
  // focus build-up: add a frame to the canvas. On the dry pass nothing else paces the GPU (no frame is encoded), so
  // keep at most two frames of focus work queued: otherwise decoding races ahead and queues minutes of GPU work.
  const dryFences = [];
  const focusStep = async (k, tex, info) => {
    if (!(fb && !again && SW.sync('draw', () => fb.step(k, tex, info)))) return;
    readCount++;
    if (dry) { dryFences.push(R.gl.fenceSync(R.gl.SYNC_GPU_COMMANDS_COMPLETE, 0)); R.gl.flush(); if (dryFences.length > 2) await SW.wait('gpuWait', R.waitFence(dryFences.shift())); }
  };
  const focusGrain = f => { if (fb && !fb.grainSet) { try { fb.setGrain(SW.sync('grain', () => grainOfFrame(f))); } catch (e) { fb.grainSet = true; } } };
  const Mi = i => plan.M.subarray(4 * i, 4 * i + 4);
  // flicker stripes and uneven brightness: each decoded frame is corrected as it goes onto the GPU (plan.deband: js/app/base.js debandFn)
  // (on the way an HDR signal may be converted: the frame's info then says so, for whoever draws it)
  const db = (k, info) => fixFor(plan.deband, clip.times[k], info);
  const lerpM = (a, b, u) => [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]), a[2] + u * (b[2] - a[2]), a[3] + u * (b[3] - a[3])];
  // In-between frames and Extra clean need a small greyscale copy of each frame to measure motion.
  const [aw, ah] = analysisSize(clip);
  const motion = (interpCount || plan.denoise) ? new MotionPool(aw, ah, Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 2))) : null;
  const lumPool = [];
  // start reading frame tex's grey copy back; resolves to its RGBA rows (ArrayBuffer)
  const lumaOf = (tex, info, hasMips) => {
    const a0 = activeNow();
    const pb = lumPool.pop() || R.makePackBuffer(aw * ah * 4);
    const f = SW.sync('motionPrep', () => R.analysisAsync(tex, info, aw, ah, pb, hasMips));
    T.analysis += activeNow() - a0;
    return (async () => { await R.waitFence(f); const out = new Uint8Array(aw * ah * 4); SW.sync('motionPrep', () => R.collect(pb, out)); lumPool.push(pb); return out.buffer; })();
  };
  const normFlow = (gw, gh, x, y) => { const d = new Float32Array(gw * gh * 2); for (let k = 0; k < gw * gh; k++) { d[2 * k] = x[k] / ah; d[2 * k + 1] = y[k] / ah; } return d; };
  const awaitFlow = async p => { const w0 = activeNow(); try { return await SW.wait('motionWait', p); } finally { T.flowWait += activeNow() - w0; } };

  // ── Producer → consumer. The producer (decoder callback) uploads each needed frame and starts its motion
  // measurement; the consumer draws and encodes in order. The producer may run a few frames ahead, so the motion
  // for the next pairs is being worked out while the current ones are drawn. ──
  const texPool = [];
  const run = async (produce, consume, ahead) => {
    const queue = []; let ended = false, cErr = null, live = 0, wakeC = null, wakeP = null;
    const pokeC = () => { if (wakeC) { const w = wakeC; wakeC = null; w(); } };
    const pokeP = () => { if (wakeP) { const w = wakeP; wakeP = null; w(); } };
    const ctl = {
      // consumer side
      next: async () => {
        const w0 = activeNow(), was = SW.to('decodeWait');
        while (!queue.length && !ended && !(signal && signal.aborted)) await new Promise(r => { wakeC = r; setTimeout(r, 250); });
        SW.to(was);
        T.srcWait += activeNow() - w0;
        return queue.length && !(signal && signal.aborted) ? queue.shift() : null;
      },
      release: e => { if (e && !e.released) { e.released = true; if (e.tex) texPool.push(e.tex); e.tex = null; live--; pokeP(); } },
      // producer side
      room: async () => {
        const w0 = activeNow();
        while (live >= ahead && !cErr && !(signal && signal.aborted)) await new Promise(r => { wakeP = r; });
        T.aheadWait += activeNow() - w0;
        if (cErr) throw cErr;
      },
      push: e => { live++; queue.push(e); pokeC(); },
      check: () => { if (cErr) throw cErr; },
    };
    const consumer = consume(ctl).catch(e => { cErr = e; pokeP(); });
    let pErr = null;
    try {
      const r = await decodeRange(clip, { fromUs, toUs, signal, clock: SW, onFrame: f => { if (cErr) { f.close(); throw cErr; } return produce(f, ctl); } });
      if (r) decRebuilt += r.rebuilt;
    } catch (e) { pErr = e; }
    ended = true; pokeC();
    await consumer;   // draws whatever was already read (a read failure near the end still leaves a usable video)
    for (const e of queue.splice(0)) ctl.release(e);
    if (cErr) throw cErr;
    if (pErr) throw pErr;
  };

  // ── plain path (+ in-between frames, + focus build-up) ──
  const runPlain = () => {
    let lastE = null;
    const produce = async (f, ctl) => {
      const k = tsIndex.get(f.timestamp);
      if (k === undefined || !usedFrames.has(k)) { f.close(); return; }
      await ctl.room();
      const info = frameInfo(clip, f), m = Mi(k);
      const mip = Math.hypot(m[0], m[1]) * info.dispH / outH > 1.25;
      const u0 = activeNow();
      const tex = texPool.pop() || R.makeTex();
      SW.sync('upload', () => { R.uploadTex(tex, f, db(k, info)); if (mip) R.mipTex(tex); });
      T.upload += activeNow() - u0;
      focusGrain(f);
      const needLum = motion && !dry && (betweens(k) || betweens(k - 1));
      const lum = needLum ? lumaOf(tex, info, mip) : null;
      f.close();
      const e = { k, tex, info, mip, lum, flowPrev: null };
      if (lum && lastE && lastE.k === k - 1 && lastE.lum && betweens(k - 1)) {
        const a = lastE.lum;
        e.flowPrev = Promise.all([a, lum]).then(([x, y]) => motion.flow(x, y));
        e.flowPrev.catch(() => {});
      }
      lastE = e;
      ctl.push(e);
      await maybeProgress();
    };
    const holdFrames = async (p, list) => { R.useSrc(p.tex, p.info, p.mip); for (const [ts] of list) await show(Mi(p.k), lookFor(clip.times[p.k]), { pxScale: 1, focus: fo(p.k) }, ts); };
    const consume = async ctl => {
      let prev = null;
      for (let e; (e = await ctl.next());) {
        const pb = prev && betweens(prev.k);
        if (pb && prev.k === e.k - 1) {
          const F = dry || !e.flowPrev ? null : await awaitFlow(e.flowPrev);
          if (!F) { if (!dry) await holdFrames(prev, pb); }
          else {
            R.useSrc(prev.tex, prev.info, prev.mip); R.useSrcB(e.tex);
            SW.sync('draw', () => R.setFlow(F.gw, F.gh, normFlow(F.gw, F.gh, F.fx, F.fy)));
            const iA = prev.k, mA = Mi(iA), mB = Mi(iA + 1), tA = clip.times[iA], tB = clip.times[iA + 1];
            for (const [ts, u] of pb) await show(lerpM(mA, mB, u), lookFor(tA + u * (tB - tA)), { pxScale: 1, interp: u, focus: fo(iA, u, iA + 1) }, ts);
          }
        } else if (pb) await holdFrames(prev, pb);   // its next frame is missing: hold it instead
        ctl.release(prev);
        await focusStep(e.k, e.tex, e.info);
        R.useSrc(e.tex, e.info, e.mip);
        const outs = byFrame.get(e.k);
        if (outs) for (const ts of outs.whole) await show(Mi(e.k), lookFor(clip.times[e.k]), { pxScale: 1, focus: fo(e.k) }, ts);
        prev = e;
        await maybeProgress(true);
      }
      // last frame still owes in-between frames (end of range): hold it
      if (prev && betweens(prev.k) && !(signal && signal.aborted)) await holdFrames(prev, betweens(prev.k));
      ctl.release(prev);
    };
    return run(produce, consume, motion && !dry ? 5 : 3);
  };

  // ── Extra clean: each frame blended with its ±2 neighbours along measured motion ──
  const D = 2;
  const runDenoised = async () => {
    let H = 0.03, grainChecks = 0;
    // Blend threshold follows the clip's real grain: only differences grain could explain get averaged.
    const gcv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(192, 192) : Object.assign(document.createElement('canvas'), { width: 192, height: 192 });
    const gctx = gcv.getContext('2d', { willReadFrequently: true });
    const measureGrain = f => {
      try {
        const W = f.displayWidth, Hh = f.displayHeight, sz = 192, est = [];
        for (const [fx, fy] of [[0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92], [0.5, 0.5], [0.5, 0.1], [0.1, 0.5]]) {
          const x = Math.round(fx * (W - sz)), y = Math.round(fy * (Hh - sz));
          gctx.drawImage(f, x, y, sz, sz, 0, 0, sz, sz);
          est.push(grainSigma(gctx.getImageData(0, 0, sz, sz).data, sz, sz));
        }
        est.sort((a, b) => a - b);
        const sigma = est[1];                                   // quietest areas = grain, not texture
        const sd = sigma * Math.sqrt(2 / 5);                    // spread of a 5-tap patch difference from grain alone
        const h = Math.min(0.06, Math.max(0.004, 3.5 * sd));
        H = grainChecks ? 0.7 * H + 0.3 * h : h; grainChecks++;
        if (fb && !fb.grainSet) fb.setGrain(sigma);
      } catch (e) { /* keep previous */ }
    };
    const needed = usedFrames;
    const near = k => { for (let d = -D; d <= D; d++) if (needed.has(k + d)) return true; return false; };
    let lastP = null;
    const produce = async (f, ctl) => {
      const k = tsIndex.get(f.timestamp);
      if (k === undefined || !near(k)) { f.close(); return; }
      await ctl.room();
      const info = frameInfo(clip, f), m = Mi(k);
      const mip = Math.hypot(m[0], m[1]) * info.dispH / outH > 1.25;
      if (grainChecks === 0 || (k % 30 === 0 && grainChecks < 20)) SW.sync('grain', () => measureGrain(f));
      const u0 = activeNow();
      const tex = texPool.pop() || R.makeTex();
      SW.sync('upload', () => R.uploadTex(tex, f, db(k, info)));
      T.upload += activeNow() - u0;
      const lum = lumaOf(tex, info, false);
      f.close();
      const e = { k, tex, info, mip, lum, H, sharp: 0, flowPrev: null };
      if (lastP && lastP.k === k - 1) {
        const p = lastP;
        e.flowPrev = Promise.all([p.lum, lum]).then(([x, y]) => motion.flow(x, y)).then(F => {
          p.sharp = F.sharpA; e.sharp = F.sharpB;
          return { fw: { gw: F.gw, gh: F.gh, w: aw, h: ah, x: F.fx, y: F.fy }, bw: { gw: F.gw, gh: F.gh, w: aw, h: ah, x: F.bx, y: F.by } };
        });
        e.flowPrev.catch(() => {});
      }
      lastP = e;
      ctl.push(e);
      await maybeProgress();
    };
    const consume = async ctl => {
      const raw = new Map(), flowPool = [], targets = [], done = new Set();
      let flip = 0, lastK = -2, prevC = null, Hcur = H;
      const fwOf = async c => { const e = raw.get(c + 1); return e && e.flowPrev ? (await awaitFlow(e.flowPrev)).fw : null; };   // c → c+1
      const bwOf = async c => { const e = raw.get(c); return e && e.flowPrev && raw.has(c - 1) ? (await awaitFlow(e.flowPrev)).bw : null; };   // c → c−1
      const flowTex = F => { const t = flowPool.pop() || R.makeTex(); SW.sync('draw', () => R.setFlowTex(t, F.gw, F.gh, normFlow(F.gw, F.gh, F.x, F.y))); return t; };
      const holdPrev = async () => {
        const pb = prevC && betweens(prevC.c);
        if (pb && !prevC.betweenDone) {
          R.useSrc(prevC.tex, prevC.info, prevC.mip);
          for (const [ts] of pb) await show(Mi(prevC.c), lookFor(clip.times[prevC.c]), { pxScale: 1, focus: fo(prevC.c) }, ts);
          prevC.betweenDone = true;
        }
      };
      const ready = async (c, tex, C) => {
        const pb = prevC && betweens(prevC.c);
        const F = pb && prevC.c === c - 1 ? await fwOf(c - 1) : null;
        if (F) {
          R.useSrc(prevC.tex, prevC.info, prevC.mip); R.useSrcB(tex);
          SW.sync('draw', () => R.setFlow(F.gw, F.gh, normFlow(F.gw, F.gh, F.x, F.y)));
          const mA = Mi(c - 1), mB = Mi(c), tA = clip.times[c - 1], tB = clip.times[c];
          for (const [ts, u] of pb) await show(lerpM(mA, mB, u), lookFor(tA + u * (tB - tA)), { pxScale: 1, interp: u, focus: fo(c - 1, u, c) }, ts);
          prevC.betweenDone = true;
        } else await holdPrev();
        await focusStep(c, tex, C.info);
        R.useSrc(tex, C.info, C.mip);
        const outs = byFrame.get(c);
        if (outs) for (const ts of outs.whole) await show(Mi(c), lookFor(clip.times[c]), { pxScale: 1, focus: fo(c) }, ts);
        prevC = { c, tex, info: C.info, mip: C.mip };
      };
      const finalize = async c => {
        if (done.has(c) || !raw.has(c) || !needed.has(c)) return;
        done.add(c);
        const C = raw.get(c), neigh = [], used = [];
        const fwc = await fwOf(c), bwc = await bwOf(c), fw1 = fwc ? await fwOf(c + 1) : null, bw1 = bwc ? await bwOf(c - 1) : null;
        // a blurrier neighbour (shake blur, focus drift) would soften the result: weight it down
        const add = (k, F) => {
          if (!raw.has(k) || !F) return;
          const ft = flowTex(F); used.push(ft);
          const r = raw.get(k).sharp / Math.max(1e-6, C.sharp);
          neigh.push({ tex: raw.get(k).tex, flowTex: ft, weight: Math.min(1, r * r) });
        };
        add(c + 1, fwc);
        add(c - 1, bwc);
        if (fwc && fw1) add(c + 2, chainField(fwc, fw1));
        if (bwc && bw1) add(c - 2, chainField(bwc, bw1));
        if (!targets.length) for (let k = 0; k < 2; k++) targets.push(R.makeTarget(C.info.texW, C.info.texH));
        const tgt = targets[flip]; flip ^= 1;
        SW.sync('draw', () => R.denoise(C.tex, neigh, C.info, tgt, Hcur, C.mip));
        flowPool.push(...used);
        await ready(c, tgt.t, C);
      };
      const flushAll = async () => { for (const c of [...raw.keys()].sort((a, b) => a - b)) await finalize(c); };
      const evict = keep => { for (const k of [...raw.keys()]) if (k < keep) { ctl.release(raw.get(k)); raw.delete(k); } };
      for (let e; (e = await ctl.next());) {
        const k = e.k;
        if (k !== lastK + 1) { await flushAll(); await holdPrev(); evict(Infinity); prevC = null; }
        lastK = k; Hcur = e.H;
        raw.set(k, e);
        await finalize(k - D);
        evict(k - 2 * D);
        await maybeProgress(true);
      }
      if (!(signal && signal.aborted)) { await flushAll(); await holdPrev(); }
      evict(Infinity);
      if (dry) {   // first pass of "sharp from the start": free this pass's frames before the second pass allocates its own
        const gl = R.gl;
        for (const t of [...texPool.splice(0), ...flowPool]) gl.deleteTexture(t);
        for (const t of targets) { gl.deleteTexture(t.t); gl.deleteFramebuffer(t.fb); }
      } else for (const t of flowPool) R.gl.deleteTexture(t);
      console.info(`MacroCut extra clean: blend threshold ${H.toFixed(4)}`);
    };
    // at most ±2 neighbours and the frame itself in use, plus a couple of frames read ahead for the motion threads
    return run(produce, consume, 2 * D + 1 + 2);
  };

  const runOnce = () => (plan.denoise ? runDenoised() : runPlain());
  // with replays: one run of the clip after another, each reading just its own stretch (Extra clean: two frames more either side)
  const runPass = async () => {
    if (!passes) return runOnce();
    const N = clip.times.length, more = plan.denoise ? D : 0;
    for (const p of passes) {
      if (signal && signal.aborted) return;
      if (dry && p.replay) continue;
      const list = ticks.slice(p.from, p.to);
      mapFrames(list); usedFrames = framesOf(list); again = p.replay;
      let lo = N, hi = 0; for (const k of usedFrames) { lo = Math.min(lo, k); hi = Math.max(hi, k); }
      fromUs = Math.round(clip.times[Math.max(0, lo - more)] * 1e6) - 1; toUs = Math.round(clip.times[Math.min(N - 1, hi + more)] * 1e6) + 1;
      await runOnce();
    }
    again = false;
  };
  SW.to('other');
  try {
    if (twoPass) {
      // "sharp from the start": pass 1 builds each pose's canvas; pass 2 starts every pose from it
      dry = true; fb.startPass(1);
      await runPass();
      for (const f of dryFences.splice(0)) await R.waitFence(f);
      dry = false; fb.startPass(2);
      if (!(signal && signal.aborted)) await runPass();
    } else await runPass();
    if (!(signal && signal.aborted)) await flushOut();
  } catch (e) {
    // Nearly done and the encoder is fine: keep the video instead of throwing it away; it just ends a moment early.
    if (!encErr && encoder && encoder.state === 'configured' && emitted >= outCount * 0.9 && !(signal && signal.aborted)) {
      console.warn('salvaging export', e); salvaged = e;
      try { await flushOut(); } catch (e2) { console.warn('salvage flush', e2); }
    } else {
      closeEncoder(); if (fb) fb.dispose(); if (motion) motion.close(); R.dispose();
      // HEVC that fails at the start (a phone whose HEVC encoder or file layout we can't use): make it in H.264 instead
      if (enc.mux === 'hevc' && emitted <= 30 && e && typeof e === 'object' && !(signal && signal.aborted)) e.retryAvc = true;
      else if (Y && emitted <= 30 && e && typeof e === 'object' && (e.fromYuv || e === encErr) && !(signal && signal.aborted)) e.retryCanvas = true;
      throw e;
    }
  }
  SW.to('other');
  const nWorkers = motion ? motion.workers.length : 0;
  if (motion) motion.close();
  const focusInfo = fb ? { mode: fb.mode, frames: readCount, canvas: `${fb.geo.AW}×${fb.geo.AH}` } : null;
  if (fb) { console.info(`MacroCut focus build-up: ${fb.mode}, canvas ${fb.geo.AW}×${fb.geo.AH}, decisions ${fb.geo.DW}×${fb.geo.DH}, ${fb.steps} frame updates`); fb.dispose(); }
  R.dispose();
  if (signal && signal.aborted) { closeEncoder(); return null; }
  if (!encoder) throw new Error('Nothing was rendered: the clip could not be read.');
  const f0 = activeNow();
  SW.to('flush');
  // taken back after its last frame was written: there's nothing left for it to finish
  const allOut = () => encErr && reclaimed(encErr) && !encErr.mismatch && encOut === encoded;
  if (!allOut()) { try { await encoder.flush(); } catch (e) { if (!encErr) encErr = e; } }
  T.encWait += activeNow() - f0;
  if (encErr && !allOut()) throw encErr;
  SW.to('finish');
  closeEncoder();
  addAudioUpTo(Infinity);
  muxer.finalize();
  const blob = sink.blob('video/mp4');
  SW.sync('page', () => onProgress(1));
  const total = activeNow() - tStart, clock = SW.read();
  const timing = { total, ...T, outMode: Y ? 'yuv' : 'canvas', encoderHw: enc.hw, workers: nWorkers, clock };
  console.info('MacroCut timing ' + JSON.stringify({ total: Math.round(clock.total), ms: Object.fromEntries(Object.entries(clock.ms).map(([k, v]) => [k, Math.round(v)])), side: clock.side, outMode: timing.outMode, encoderHw: enc.hw }));
  return { blob, codec: enc.cfg.codec, hardware: enc.hw, bitrate, bitrateMode: enc.bitrateMode, route: Y ? 'gpu' : 'canvas', frames: emitted, hasAudio: withAudio, soundCleaned: !!cleanEnc && cleaned, slowSilent, soundCodec: cleanEnc ? cleanEnc.mux : withAudio ? 'aac' : null, soundNote, duration, interpolated: interpCount, cleaned: !!plan.denoise, focus: focusInfo,
    shortBy: salvaged ? Math.max(0, (outCount - emitted) / fps) : 0,
    rebuilt: { decoder: decRebuilt, encoder: encRebuilt },
    timing };
}

// Grain level of a decoded frame (sampled at full resolution in 7 patches; second-quietest = grain, not texture).
let _gcv = null;
export function grainOfFrame(f) {
  const sz = 192;
  if (!_gcv) _gcv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(sz, sz) : Object.assign(document.createElement('canvas'), { width: sz, height: sz });
  const ctx = _gcv.getContext('2d', { willReadFrequently: true }), W = f.displayWidth, H = f.displayHeight, est = [];
  for (const [fx, fy] of [[0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92], [0.5, 0.5], [0.5, 0.1], [0.1, 0.5]]) {
    ctx.drawImage(f, Math.round(fx * (W - sz)), Math.round(fy * (H - sz)), sz, sz, 0, 0, sz, sz);
    est.push(grainSigma(ctx.getImageData(0, 0, sz, sz).data, sz, sz));
  }
  est.sort((a, b) => a - b);
  return est[1];
}

/**
 * Stacked still: frames within ±radius of frame c are lined up on it and fused, keeping the sharpest version
 * of each region. Returns { blob, before, frames, stats }. opts: { M, look, outW, outH, radius, maxFrames, onProgress, signal,
 * scoreLook } — with scoreLook, stats also holds the still and the centre frame rendered with it at HD size, for scoring.
 */
export async function stackStill(clip, c, opts) {
  const { M, look, outW, outH, radius = 0.3, maxFrames = 20, onProgress = () => {}, signal } = opts;
  const T = clip.times, near = [];
  for (let i = 0; i < T.length; i++) if (Math.abs(T[i] - T[c]) <= radius + 1e-6) near.push(i);
  const step = Math.max(1, Math.ceil(near.length / maxFrames));
  const keep = new Set(near.filter(i => (i - c) % step === 0));
  const lo = Math.min(...keep), hi = Math.max(...keep);
  const tsIndex = new Map(); T.forEach((t, i) => tsIndex.set(Math.round(t * 1e6), i));
  const [aw, ah] = analysisSize(clip);
  const ds = new Downscaler(aw, ah), gb = new Uint8Array(aw * ah);
  const pyr = new Map(); let cGray = null, sigma = 0.004, sharpC = 0;
  const range = { fromUs: Math.round(T[lo] * 1e6) - 1, toUs: Math.round(T[hi] * 1e6) + 1, signal };
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(outW, outH) : Object.assign(document.createElement('canvas'), { width: outW, height: outH });
  const R = new Renderer(canvas); R.setSize(outW, outH);
  const centreTex = R.makeTex();
  // pass 1: small greyscale copies → motion of every frame relative to the centre; full-size centre kept on the GPU
  try {
    await decodeRange(clip, { ...range, onFrame: f => {
      const i = tsIndex.get(f.timestamp);
      if (keep.has(i)) {
        ds.grabBytes(f, frameInfo(clip, f), gb);
        pyr.set(i, buildPyramid(Float32Array.from(gb), aw, ah, 4));
        if (i === c) { cGray = gb.slice(); R.uploadTex(centreTex, f, fixFor(opts.deband, T[i], frameInfo(clip, f))); R.mipTex(centreTex); try { sigma = grainOfFrame(f); } catch (e) { /* keep default */ } }
      }
      f.close();
    } });
  } catch (e) { R.dispose(); throw e; } finally { ds.dispose(); }
  if (signal && signal.aborted) { R.dispose(); return null; }
  if (!pyr.has(c)) { R.dispose(); throw new Error('Couldn\'t read the chosen frame.'); }
  sharpC = frameSharpness(pyr.get(c)[0].d, aw, ah);
  const flows = new Map(), order = [...keep].sort((a, b) => Math.abs(a - c) - Math.abs(b - c)), moves = [];
  let n = 0;
  for (const i of order) {
    if (!pyr.has(i)) continue;
    if (i === c) { flows.set(i, null); continue; }
    const F = denseFlow(null, null, aw, ah, { pyrA: pyr.get(c), pyrB: pyr.get(i), guess: globalShift(pyr.get(c), pyr.get(i), 16) });
    if (F.validFrac >= 0.2) flows.set(i, F);
    // for the stack score: how far this frame sat from the centre one (median of the reliable motion), and when
    const mx = [], my = [];
    for (let k = 0; k < F.gw * F.gh; k++) if (F.valid[k]) { mx.push(F.fx[k]); my.push(F.fy[k]); }
    if (mx.length) { mx.sort((a, b) => a - b); my.sort((a, b) => a - b); moves.push([T[i] - T[c], mx[mx.length >> 1], my[my.length >> 1], F.validFrac]); }
    onProgress(0.4 * (++n) / order.length);
    await tick();
  }
  // pass 2: line every frame up on the centre and fuse
  const toBlob = () => canvas.convertToBlob ? canvas.convertToBlob({ type: 'image/png' }) : new Promise(r => canvas.toBlob(r, 'image/png'));
  // for the stack score (opts.scoreLook): the picture as it is now on the canvas, shrunk to HD size (short side ≤ 1080)
  const scoreK = Math.min(1, (opts.scoreShort || 1080) / Math.min(outW, outH)), sw = Math.max(16, Math.round(outW * scoreK)), sh = Math.max(16, Math.round(outH * scoreK));
  const grab = () => {
    const c2 = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(sw, sh) : Object.assign(document.createElement('canvas'), { width: sw, height: sh });
    const g = c2.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(canvas, 0, 0, sw, sh);
    return { w: sw, h: sh, data: g.getImageData(0, 0, sw, sh).data };
  };
  let before = null, used = 0, info = null, scoreSingle = null, scoreStill = null;
  try {
    const frameTex = R.makeTex(), flowTex = R.makeTex(), grayTex = R.makeTex();
    R.setGrayTex(grayTex, aw, ah, cGray); R.stackCentre(centreTex);
    const zero = new Float32Array(4);
    // grain sets the floor below which "sharpness" is just noise; tolerance for "agrees with centre" at coarse scale
    // grain's own contribution to the band-pass sharpness measure (≈0.2σ² for white noise) is subtracted
    // 8-bit footage can't have less than ~half a code value of noise (a flat patch can measure 0)
    sigma = Math.max(sigma, 0.002);
    const noise = 0.2 * sigma * sigma * (opts.noiseScale ?? 1), eps = Math.max((opts.epsScale ?? 4) * noise, opts.epsMin ?? 1e-4), tol = opts.tol ?? 0.06, pw = opts.pow ?? 8;
    let started = false;
    // two passes over the frames: (0) the sharpest agreeing view of every spot, (1) blend weighted relative to it
    for (const mode of [0, 1]) {
      if (mode === 1) R.stackSecondPass();
      used = 0;
      await decodeRange(clip, { ...range, onFrame: async f => {
        const i = tsIndex.get(f.timestamp);
        if (!flows.has(i)) { f.close(); return; }
        info = frameInfo(clip, f);
        if (!started) { R.stackBegin(info.texW, info.texH); started = true; }
        R.uploadTex(frameTex, f, fixFor(opts.deband, T[i], info)); f.close(); R.mipTex(frameTex);
        const F = flows.get(i);
        if (F) {
          const d = new Float32Array(F.gw * F.gh * 2);
          for (let k = 0; k < F.gw * F.gh; k++) { d[2 * k] = F.fx[k] / ah; d[2 * k + 1] = F.fy[k] / ah; }
          R.setFlowTex(flowTex, F.gw, F.gh, d);
        } else R.setFlowTex(flowTex, 2, 1, zero);
        const lod = Math.max(0, Math.log2(info.dispH / ah));
        // the centre frame gets a head start: where views are equally sharp, the unwarped original is the safest
        R.stackAdd(frameTex, flowTex, grayTex, info, { eps, tol, lod, noise, pow: pw, mode, bias: i === c ? 2 : 1 });
        used++;
        if (mode === 1 && i === c) {   // the plain centre frame, for before/after
          R.useSrc(frameTex, info, Math.hypot(M[0], M[1]) * info.dispH / outH > 1.25);
          R.render(M, look, { pxScale: 1, black: !!opts.black }); before = await toBlob();
          if (opts.scoreLook) { R.render(M, opts.scoreLook, { pxScale: 1, black: !!opts.black }); scoreSingle = grab(); }
        }
        onProgress(0.4 + 0.3 * mode + 0.3 * used / flows.size);
        await tick();
      } });
      if (signal && signal.aborted) return null;
    }
    if (signal && signal.aborted) return null;
    const mip = Math.hypot(M[0], M[1]) * info.dispH / outH > 1.25;
    const out = R.makeTarget(info.texW, info.texH);
    R.stackFinish(out, mip);
    R.useSrc(out.t, info, mip);
    R.render(M, look, { pxScale: 1, black: !!opts.black });
    const blob = await toBlob();
    if (opts.scoreLook) { R.render(M, opts.scoreLook, { pxScale: 1, black: !!opts.black }); scoreStill = grab(); }
    onProgress(1);
    // what the stack score needs from the stacking itself: frames offered / lined up, and each frame's offset from the
    // centre in "HD pixels" of the finished still (1080 to its height), so shake reads the same at any size or zoom
    const hd = 1080 / (ah * Math.hypot(M[0], M[1]));
    const stats = { offered: keep.size, lined: flows.size, moves: moves.map(([dt, dx, dy, v]) => [dt, dx * hd, dy * hd, v]), sigma,
      still: scoreStill, single: scoreSingle, outShort: Math.min(outW, outH) };
    return { blob, before, frames: used, sharpC, sigma, stats };
  } finally { R.dispose(); }
}
