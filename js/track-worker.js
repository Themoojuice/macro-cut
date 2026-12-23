// Background thread for motion tracking: the main thread keeps decoding while this tracks. It also measures
// flicker stripes and the glow (js/band.js) on the same small frames, and fits the stripes at the end.
import { MotionTracker, frameSharpness } from './core.js';
import { BandProbe, fitBands } from './band.js';
let tracker = null, w = 0, h = 0, g = null, probe = null, store = [], lastI = -2, q = 0;
self.onmessage = e => {
  const m = e.data;
  if (m.type === 'init') {
    w = m.w; h = m.h; g = new Float32Array(w * h); q = m.q || 0;
    tracker = new MotionTracker(w, h, { roi: m.roi });
    probe = new BandProbe(w, h, q); store = []; lastI = -2;
    self.postMessage({ type: 'ready' });
  } else if (m.type === 'frame') {
    const px = new Uint8Array(m.buf);
    for (let i = 0; i < g.length; i++) g[i] = px[i];
    const r = tracker.push(g);
    if (m.i !== lastI + 1) probe.prev = null;   // a frame the decoder skipped: don't pair across it
    lastI = m.i;
    let b = null;
    try { b = probe.push(px, r.C, r.ok); store[m.i] = b.prof ? { prof: b.prof, shift: b.shift } : null; } catch (err) { b = null; }
    self.postMessage({ type: 'result', i: m.i, C: r.C, ok: r.ok, inliers: r.inliers, sharp: frameSharpness(g, w, h), glow: b ? b.glow : null, ev: b ? b.ev : null, buf: m.buf }, [m.buf]);
  } else if (m.type === 'fit') {
    let model = null;
    try { model = fitBands(store, m.times, { n: probe.n, nb: probe.nb, q }); } catch (err) { model = { found: false, why: String(err && err.message || err) }; }
    store = [];
    self.postMessage({ type: 'fit', model });
  }
};
