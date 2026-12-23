// MacroCut speed benchmark (bench.html): runs without any taps, so it can be started on a phone (or a remote test
// phone) and left alone. It makes its own 4K60 test clip with this device's video encoder (a textured, shaking
// macro-like scene with sensor-like grain), then exports it the ways the speed questions need:
//   A  4K, frames route A (GPU → I420), usual size control      — the normal export
//   B  4K, frames route B (the browser's canvas conversion)
//   S  4K, route A, strict size control (constant bitrate)
//   Q  1440p   F  1080p                                          — how much smaller presets would save
//   H  4K like B with HEVC (and the file is played back to check this phone can show it; it can be saved)
//   C  1080p route B   N  4K like A, look off
//   only on request (?only=…): R read-back probe, O / P / G old looks, V every Look v3 control on, K / L frames in flight, S loose size
//                                                                — what the look costs, old vs new, on this phone
//   K / L  4K like A with 1 / 6 frames in flight (normal 3)      — does reading back wait on queued GPU work?
// and, first, the bare cost of reading one frame back from the GPU (js/readback-probe.js; skip with ?only=… w/o R)
// each twice, in mirrored order (A N B H Q F C C F Q H B N A), so a device that slows down as it warms up slows every
// setting about equally (a straight-line slowdown cancels out in each pair's average), and times the bare video encoders (H.264 and, where the device has one, HEVC; usual and strict size control).
// Each export's time is split into buckets that add up to 100% (js/stopwatch.js). Nothing is saved.
// URL options (for tests): ?w=&h=&secs=&fps=&runs=A,B&enc=0
/* global Mp4Muxer */
import { openClip } from './media.js';
import { exportClip, probeCaps } from './engine.js';
import { computeStabilisation } from './core.js';
import { defaultLook, resolveLook, NEUTRAL } from './look.js';
import { Renderer as RendererV1, DEFAULT_LOOK as LOOK_V1 } from './gpu_v1.js';
import { Renderer as RendererV2 } from './gpu_v2.js';
import { probeReadback } from './readback-probe.js';
import { BUCKET_WORDS } from './stopwatch.js';

const $ = id => document.getElementById(id);
const P = new URLSearchParams(location.search);
const W = +P.get('w') || 3840, H = +P.get('h') || 2160, FPS = +P.get('fps') || 60, SECS = +P.get('secs') || 4, OUT_SECS = Math.min(SECS, +P.get('out') || 3);
const ONLY = P.get('runs') ? P.get('runs').split(',') : null, ENC = P.get('enc') !== '0';
const even = v => Math.max(2, Math.round(v / 2) * 2);
const round = (v, d = 1) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const status = (t, p) => { $('status').textContent = t; if (p != null) $('bar').style.width = `${Math.round(p * 100)}%`; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ── the test scene: a bigger "world" (blurry blobs + fine hair-like detail) seen through a shaking frame, a dark
// "spider" wandering across it, and fresh grain every frame (so the encoder works as hard as on real footage) ──
function makeScene(w, h) {
  const r = rng(7), ww = Math.round(w * 1.3), wh = Math.round(h * 1.3);
  const world = new OffscreenCanvas(ww, wh), g = world.getContext('2d');
  g.fillStyle = '#2a3d1c'; g.fillRect(0, 0, ww, wh);
  for (let i = 0; i < 70; i++) {
    const rad = (0.05 + 0.2 * r()) * wh, x = r() * ww, y = r() * wh, gr = g.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, `hsla(${60 + 70 * r()},45%,${25 + 35 * r()}%,0.85)`); gr.addColorStop(1, 'hsla(0,0%,0%,0)');
    g.fillStyle = gr; g.fillRect(x - rad, y - rad, 2 * rad, 2 * rad);
  }
  g.lineWidth = Math.max(1, w / 1600);
  for (let i = 0; i < 9000; i++) {
    const x = r() * ww, y = r() * wh, a = r() * Math.PI * 2, l = (0.004 + 0.025 * r()) * wh;
    g.strokeStyle = `hsla(${25 + 100 * r()},40%,${15 + 65 * r()}%,0.75)`;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + l * Math.cos(a), y + l * Math.sin(a)); g.stroke();
  }
  const grain = [];
  for (let k = 0; k < 4; k++) {
    const t = new OffscreenCanvas(256, 256), tg = t.getContext('2d'), d = tg.createImageData(256, 256);
    for (let i = 0; i < d.data.length; i += 4) { const v = r() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
    tg.putImageData(d, 0, 0); grain.push(t);
  }
  const cv = new OffscreenCanvas(w, h), c = cv.getContext('2d');
  const pats = grain.map(t => c.createPattern(t, 'repeat'));
  const draw = i => {
    const t = i / FPS, A = 0.035 * w;
    const sx = (ww - w) / 2 + A * (0.6 * Math.sin(6.3 * 1.1 * t) + 0.3 * Math.sin(6.3 * 4.3 * t + 1) + 0.1 * Math.sin(6.3 * 9 * t));
    const sy = (wh - h) / 2 + A * (0.6 * Math.sin(6.3 * 0.8 * t + 2) + 0.3 * Math.sin(6.3 * 3.7 * t) + 0.1 * Math.sin(6.3 * 11 * t + 0.5));
    c.globalAlpha = 1; c.drawImage(world, sx, sy, w, h, 0, 0, w, h);
    const bx = w * (0.35 + 0.15 * Math.sin(t * 0.9)), by = h * (0.5 + 0.1 * Math.sin(t * 1.3)), s = h * 0.09;
    c.fillStyle = '#16120e'; c.beginPath(); c.ellipse(bx, by, s * 1.6, s, 0.2 * Math.sin(t), 0, 7); c.fill();
    c.beginPath(); c.ellipse(bx + s * 1.9, by, s * 0.9, s * 0.8, 0, 0, 7); c.fill();
    c.fillStyle = '#1d3b2e'; for (const dy of [-0.3, 0.3]) { c.beginPath(); c.arc(bx + s * 2.4, by + dy * s, s * 0.22, 0, 7); c.fill(); }
    c.globalAlpha = 0.09; c.fillStyle = pats[i % 4];
    const ox = (i * 97) % 256, oy = (i * 61) % 256; c.translate(-ox, -oy); c.fillRect(ox, oy, w, h); c.setTransform(1, 0, 0, 1, 0, 0);
    return cv;
  };
  return draw;
}

async function supported(cfg) { try { return !!(await VideoEncoder.isConfigSupported(cfg)).supported; } catch (e) { return false; } }

// Encode n frames of the scene. With mux, returns the MP4 as a File (the test clip); otherwise only the figures.
async function encodeScene({ w, h, n, codec, mode = 'variable', bitrate, hw, mux = false, onP = () => {} }) {
  const cfg = { codec, width: w, height: h, framerate: FPS, bitrate, bitrateMode: mode, latencyMode: 'quality', hardwareAcceleration: hw ? 'prefer-hardware' : 'no-preference' };
  if (codec.startsWith('avc')) cfg.avc = { format: 'avc' };
  if (codec.startsWith('hvc')) cfg.hevc = { format: 'hevc' };
  const draw = makeScene(w, h);
  const muxer = mux ? new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), video: { codec: codec.startsWith('avc') ? 'avc' : 'hevc', width: w, height: h, frameRate: FPS }, fastStart: 'in-memory' }) : null;
  let bytes = 0, err = null, out = 0, drawMs = 0;
  const enc = new VideoEncoder({ output: (ch, meta) => { bytes += ch.byteLength; out++; if (muxer) muxer.addVideoChunk(ch, meta); }, error: e => { err = e; } });
  enc.configure(cfg);
  const t0 = performance.now();
  for (let i = 0; i < n && !err; i++) {
    while (enc.encodeQueueSize > 4 && !err) await new Promise(r => { enc.addEventListener('dequeue', r, { once: true }); setTimeout(r, 50); });
    const d0 = performance.now();
    const vf = new VideoFrame(draw(i), { timestamp: Math.round(i * 1e6 / FPS), duration: Math.round(1e6 / FPS) });
    drawMs += performance.now() - d0;
    enc.encode(vf, { keyFrame: i % FPS === 0 }); vf.close();
    if (i % 10 === 0) { onP(i / n); await sleep(0); }
  }
  if (!err) await enc.flush().catch(e => { err = e; });
  const ms = performance.now() - t0;
  if (enc.state !== 'closed') enc.close();
  if (err) throw err;
  const r = { codec, mode, hw, frames: out, fps: round(out / (ms / 1000)), targetMbps: round(bitrate / 1e6), mbps: round(bytes * 8 / (out / FPS) / 1e6), drawPct: round(100 * drawMs / ms) };
  if (muxer) { muxer.finalize(); r.file = new File([muxer.target.buffer], `bench-${w}x${h}.mp4`, { type: 'video/mp4' }); }
  return r;
}

const screenHz = () => new Promise(res => {
  const ts = []; let n = 0;
  const step = t => { ts.push(t); if (++n < 31) requestAnimationFrame(step); else { const d = ts.slice(1).map((x, i) => x - ts[i]).sort((a, b) => a - b); res(Math.round(1000 / d[d.length >> 1])); } };
  requestAnimationFrame(step); setTimeout(() => res(null), 2000);
});

const rows = [];
let hevcBlob = null;
// plays in a <video>: metadata, a seek to the middle, and a decoded frame there (within 10 s)
function playsBack(blob) {
  return new Promise(res => {
    const v = document.createElement('video'), url = URL.createObjectURL(blob);
    const done = r => { clearTimeout(t); v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); res(r); };
    const t = setTimeout(() => done({ ok: false, why: 'timed out' }), 10000);
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.onerror = () => done({ ok: false, why: (v.error && v.error.message) || 'error ' + (v.error && v.error.code) });
    v.onloadedmetadata = () => { v.currentTime = v.duration / 2; };
    v.onseeked = () => {
      const c = document.createElement('canvas'); c.width = 64; c.height = 36;
      try { c.getContext('2d').drawImage(v, 0, 0, 64, 36); const d = c.getContext('2d').getImageData(0, 0, 64, 36).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
        done({ ok: v.videoWidth > 0, w: v.videoWidth, h: v.videoHeight, secs: Math.round(v.duration * 100) / 100, frameLevel: Math.round(s / (d.length / 4) / 3) }); }
      catch (e) { done({ ok: false, why: String(e.message || e) }); }
    };
    v.src = url;
  });
}
function addRow(cells, head = false) {
  const tr = document.createElement('tr');
  for (const [i, c] of cells.entries()) { const td = document.createElement(head ? 'th' : 'td'); td.textContent = c; if (!head && i === 1) td.className = 'n'; tr.appendChild(td); }
  $('out').appendChild(tr); rows.push(cells);
}

async function main() {
  const T0 = performance.now();
  let lock = null;
  try { lock = await navigator.wakeLock.request('screen'); } catch (e) { /* screen may sleep: keep tapping it */ }
  const ver = (navigator.userAgentData && navigator.userAgentData.brands || []).find(b => /Chrome|Chromium/.test(b.brand));
  const R = {
    bench: 'macrocut-bench-1', at: new Date().toISOString(),
    app: await (self.caches ? caches.keys() : Promise.resolve([])).then(k => k.find(x => x.startsWith('macrocut-')) || null).catch(() => null),
    chrome: ver ? ver.version : ((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || null),
    platform: (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform, mobile: !!(navigator.userAgentData && navigator.userAgentData.mobile),
    cores: navigator.hardwareConcurrency || null, memGB: navigator.deviceMemory || null, screenHz: await screenHz(), wakeLock: !!lock,
  };
  status('Checking what this device\'s encoders can do…', 0.01);
  R.caps = await probeCaps(W, H, FPS);

  // ── the test clip ──
  let src = null;
  for (const hw of [true, false]) {
    for (const codec of ['avc1.640033', 'avc1.640034', 'avc1.640032', 'avc1.640028', 'avc1.42E028']) {
      const cfg = { codec, width: W, height: H, framerate: FPS, bitrate: 80e6, avc: { format: 'avc' }, hardwareAcceleration: hw ? 'prefer-hardware' : 'no-preference' };
      if (await supported(cfg)) { src = { codec, hw }; break; }
    }
    if (src) break;
  }
  if (!src) throw new Error(`no H.264 encoder for ${W}×${H}`);
  status(`Making a ${W}×${H} ${FPS} fps test clip (${SECS} s)…`, 0.02);
  const made = await encodeScene({ w: W, h: H, n: Math.round(SECS * FPS), codec: src.codec, bitrate: 80e6, hw: src.hw, mux: true, onP: p => status(`Making the test clip… ${Math.round(p * 100)}%`, 0.02 + 0.1 * p) });
  const file = made.file; delete made.file;
  R.source = { w: W, h: H, fps: FPS, secs: SECS, ...made, MB: round(file.size / 1e6) };
  const clip = await openClip(file);
  const A = clip.dispW / clip.dispH;
  const st = computeStabilisation({ C: null, times: clip.times, mode: 'smooth', sigma: 1, strength: 1, rotation: true, zoom: true, maxCrop: 0.22, A, Ao: A, quarter: 0, rot: 0, zoomUser: 1, panX: 0, panY: 0 });
  const look = resolveLook(defaultLook());
  // white balance, whites/blacks, colour mixer, colour wheels and vignette all in use (Look v3, 17 Dec), plus Clarity and Glow (23 Dec)
  const LOOK_V3_ALL = { ...look, temp: 0.3, wbTint: 0.1, whites: 0.2, blacks: -0.2, vignette: -0.4, greenSat: -0.4, greenLum: -0.3, redSat: 0.3, orangeHue: 0.2, shadeX: 0.2, shadeY: -0.3, lightX: 0.1, lightY: 0.2, clarity: 0.5, glow: 0.5 };
  const plan = (w, h, x = {}) => ({ segments: [{ start: 0, end: Math.min(clip.duration, OUT_SECS) }], speed: 1, fps: FPS, outW: even(w), outH: even(h), M: st.M, look, audio: false, sound: null, interp: false, denoise: false, focus: null, C: null, route: 'gpu', ...x });

  // ── reading a finished frame back from the GPU, on its own (js/readback-probe.js) ──
  R.readback = [];
  if (ONLY && ONLY.includes('R')) {   // on request (?only=R,…): settled on 16 Dec (route B / auto race)
    addRow(['Reading one frame back from the GPU', 'idle ms (GB/s)', 'behind queued work / plain readPixels', 'WebGPU ms (copy part)'], true);
    for (const [w, h] of [[W, H], [W / 2, H / 2]]) {
      status(`Timing frame read-back at ${h}p…`, 0.11);
      const r = await probeReadback(w, h);
      R.readback.push(r);
      addRow([`${h}p I420 (${r.MB} MB)${r.error ? ' ✗ ' + r.error : ''}`, r.idleMs != null ? `${r.idleMs} (${r.idleGBs})` : '–',
        r.busyMs != null ? `${r.busyMs} behind ${r.loadMs} ms of work / ${r.syncMs}` : '–', r.webgpuMs != null ? `${r.webgpuMs} (${r.webgpuCopyMs})` : (r.webgpu || '–')]);
    }
  }

  // ── exports ──
  const sc = s => [W * s, H * s];
  const SETS = [
    { id: 'A', label: `${H}p · route A · strict size (normal)`, wh: sc(1), x: { bitrateMode: 'constant' } },
    { id: 'O', label: `${H}p · like A, first look (before 16 Dec)`, wh: sc(1), x: { bitrateMode: 'constant', Renderer: RendererV1, look: LOOK_V1 }, extra: true },
    { id: 'P', label: `${H}p · like A, Look v2 as first shipped (16 Dec)`, wh: sc(1), x: { bitrateMode: 'constant', Renderer: RendererV2, look: { ...look, warmth: 0, tint: 0 } }, extra: true },
    { id: 'V', label: `${H}p · like A, every Look control on`, wh: sc(1), x: { bitrateMode: 'constant', look: LOOK_V3_ALL }, extra: true },
    { id: 'N', label: `${H}p · like A, look off`, wh: sc(1), x: { bitrateMode: 'constant', look: { ...NEUTRAL } } },
    { id: 'K', label: `${H}p · like A, 1 frame in flight`, wh: sc(1), x: { bitrateMode: 'constant', outq: 1 }, extra: true },
    { id: 'L', label: `${H}p · like A, 6 frames in flight`, wh: sc(1), x: { bitrateMode: 'constant', outq: 6 }, extra: true },
    { id: 'B', label: `${H}p · route B (browser converts)`, wh: sc(1), x: { route: 'canvas' } },
    { id: 'H', label: `${H}p · like B, HEVC`, wh: sc(1), x: { route: 'canvas', codec: 'hevc' } },
    { id: 'S', label: `${H}p · route A · loose size (old default)`, wh: sc(1), x: { bitrateMode: 'variable' }, extra: true },
    { id: 'Q', label: `${Math.round(H * 2 / 3)}p · route A`, wh: sc(2 / 3) },
    { id: 'F', label: `${Math.round(H / 2)}p · route A`, wh: sc(1 / 2) },
    { id: 'C', label: `${Math.round(H / 2)}p · route B`, wh: sc(1 / 2), x: { route: 'canvas' } },
    { id: 'G', label: `${Math.round(H / 2)}p · like F, first look`, wh: sc(1 / 2), x: { Renderer: RendererV1, look: LOOK_V1 }, extra: true },
  ].filter(r => ONLY ? ONLY.includes(r.id) : !r.extra);   // extra: only when asked for (?only=…)
  const order = [...SETS, ...SETS.slice().reverse()];
  addRow(['Export (each run twice)', 'frames/s', 'where the time went', 'Mbps got / asked'], true);
  R.runs = [];
  for (const [k, run] of order.entries()) {
    const base = 0.12 + 0.68 * k / order.length, span = 0.68 / order.length, pass = k < SETS.length ? 1 : 2;
    status(`Export ${k + 1} of ${order.length}: ${run.label}…`, base);
    try {
      const res = await exportClip(clip, plan(run.wh[0], run.wh[1], run.x), { onProgress: p => status(`Export ${k + 1} of ${order.length}: ${run.label}… ${Math.round(p * 100)}%`, base + span * p) });
      const C = res.timing.clock, secs = res.frames / FPS;
      if (run.id === 'H' && res.codec.startsWith('hvc')) { hevcBlob = res.blob; }
      R.runs.push({ id: run.id, pass, label: run.label, w: even(run.wh[0]), h: even(run.wh[1]), frames: res.frames, totalMs: Math.round(C.total), fps: round(res.frames / (C.total / 1000)), codec: res.codec, hw: res.hardware, route: res.route, size: res.bitrateMode,
        targetMbps: round(res.bitrate / 1e6), mbps: round(res.blob.size * 8 / secs / 1e6), ms: Object.fromEntries(Object.entries(C.ms).map(([kk, v]) => [kk, Math.round(v)])), side: Object.fromEntries(Object.entries(C.side).map(([kk, v]) => [kk, round(v)])) });
    } catch (e) {
      R.runs.push({ id: run.id, pass, label: run.label, error: String((e && (e.name + ': ' + e.message)) || e) });
    }
    await sleep(500);
  }
  // the HEVC video just made: does this phone's own player open it and show a frame from its middle?
  if (hevcBlob) {
    status('Checking the HEVC video plays on this phone…', 0.8);
    R.hevcPlays = await playsBack(hevcBlob);
    const a = document.createElement('a'); a.href = URL.createObjectURL(hevcBlob); a.download = 'MacroCut_HEVC_test.mp4';
    a.textContent = '💾 Save the HEVC test video (to check it in Gallery and on YouTube)'; a.className = 'save-test';
    $('after').prepend(a);
  }
  // one line per setting: both runs together (frames over total time; shares from the summed buckets)
  R.summary = [];
  for (const set of SETS) {
    const two = R.runs.filter(r => r.id === set.id && r.fps);
    const err = R.runs.find(r => r.id === set.id && r.error);
    if (!two.length) { addRow([`${set.id}: ${set.label}`, '✗', err ? err.error : '', '']); continue; }
    const tot = two.reduce((a, r) => a + r.totalMs, 0), frames = two.reduce((a, r) => a + r.frames, 0), ms = {};
    for (const r of two) for (const [kk, v] of Object.entries(r.ms)) ms[kk] = (ms[kk] || 0) + v;
    const pct = Object.fromEntries(Object.entries(ms).sort((a, b) => b[1] - a[1]).map(([kk, v]) => [kk, round(100 * v / tot)]));
    const f = two[0];
    const sum = { id: set.id, label: set.label, w: f.w, h: f.h, fps: round(frames / (tot / 1000)), fpsRuns: two.map(r => r.fps), route: f.route, size: f.size, hw: f.hw, codec: f.codec, targetMbps: f.targetMbps, mbps: round(two.reduce((a, r) => a + r.mbps, 0) / two.length), pct };
    R.summary.push(sum);
    const top = Object.entries(pct).slice(0, 3).map(([kk, v]) => `${BUCKET_WORDS[kk] || kk} ${Math.round(v)}%`).join(', ');
    const note = (sum.route !== (set.x && set.x.route === 'canvas' ? 'canvas' : 'gpu') ? ` (ran as route ${sum.route === 'canvas' ? 'B' : 'A'})` : '') + (set.id === 'A' && sum.size !== 'constant' ? ' (strict not available)' : '')
      + (set.x && set.x.codec === 'hevc' ? (String(f.codec).startsWith('hvc') ? (R.hevcPlays ? (R.hevcPlays.ok ? ' (plays back ✓)' : ` (didn't play back: ${R.hevcPlays.why})`) : '') : ' (no hardware HEVC: ran as H.264)') : '');
    addRow([`${set.id}: ${set.label}${note}`, `${sum.fps} (${sum.fpsRuns.join(' / ')})`, top, `${sum.mbps} / ${sum.targetMbps}`]);
  }
  const a = R.runs.filter(r => r.id === SETS[0].id && r.fps);
  if (a.length === 2) R.warmup = round(a[1].fps / a[0].fps, 2);

  // ── bare encoders: what H.264 vs HEVC, usual vs strict size control, cost at 4K60 ──
  R.encoders = [];
  if (ENC) {
    addRow(['Encoder only (draw + encode)', 'frames/s', 'drawing share', 'Mbps got / asked'], true);
    const n = Math.min(120, Math.round(SECS * FPS));
    const list = [{ codec: src.codec, hw: src.hw, label: 'H.264' }];
    if (R.caps.hevc !== 'no' && R.caps.hevcCodec) list.push({ codec: R.caps.hevcCodec, hw: R.caps.hevc === 'hw', label: 'HEVC' });
    const jobs = list.flatMap(e => ['variable', 'constant'].map(mode => ({ ...e, mode })));
    for (const [k, j] of jobs.entries()) {
      status(`Encoder test ${k + 1} of ${jobs.length}: ${j.label}, ${j.mode === 'constant' ? 'strict' : 'loose'} size…`, 0.8 + 0.18 * k / jobs.length);
      try {
        if (!await supported({ codec: j.codec, width: W, height: H, framerate: FPS, bitrate: 50e6, bitrateMode: j.mode, hardwareAcceleration: j.hw ? 'prefer-hardware' : 'no-preference' })) throw new Error('not supported');
        const r = await encodeScene({ w: W, h: H, n, codec: j.codec, mode: j.mode, bitrate: 50e6, hw: j.hw });
        R.encoders.push({ label: j.label, ...r });
        addRow([`${j.label} ${j.hw ? 'hardware' : 'software'}, ${j.mode === 'constant' ? 'strict' : 'loose'} size`, `${r.fps}`, `${r.drawPct}%`, `${r.mbps} / ${r.targetMbps}`]);
      } catch (e) {
        R.encoders.push({ label: j.label, codec: j.codec, mode: j.mode, error: String((e && e.message) || e) });
        addRow([`${j.label}, ${j.mode === 'constant' ? 'strict' : 'loose'} size`, '✗', String((e && e.message) || e), '']);
      }
    }
  }
  R.totalS = round((performance.now() - T0) / 1000);
  if (lock) lock.release().catch(() => {});
  return R;
}

window.__bench = main().then(R => {
  const json = JSON.stringify(R);
  status(`Done in ${Math.round(R.totalS)} s.${R.warmup != null ? ` Warm-up check: the last export ran at ${Math.round(R.warmup * 100)}% of the first one's speed (each line averages an early and a late run).` : ''}`, 1);
  $('json').value = json; $('after').style.display = '';
  $('copy').onclick = async () => { try { await navigator.clipboard.writeText(json); $('copy').textContent = '✓ Copied'; } catch (e) { $('json').focus(); $('json').select(); } };
  console.info('MacroCut bench ' + json);
  return R;
}, e => {
  status('Benchmark stopped: ' + ((e && e.message) || e));
  console.error(e);
  throw e;
});
