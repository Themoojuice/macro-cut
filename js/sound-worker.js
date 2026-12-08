// Background thread for sound clean-up: keeps the clip's decoded sound, re-runs the clean-up when settings change.
import { cleanSound } from './sound.js';
let src = null;
self.onmessage = e => {
  const m = e.data;
  if (m.type === 'load') { src = { chans: m.chans, sr: m.sr }; self.postMessage({ type: 'loaded', id: m.id }); return; }
  if (m.type === 'run') {
    if (!src) { self.postMessage({ type: 'error', id: m.id, message: 'no sound loaded' }); return; }
    try {
      let last = 0;
      const r = cleanSound(src.chans, src.sr, m.opts, p => { const now = Date.now(); if (now - last > 120) { last = now; self.postMessage({ type: 'progress', id: m.id, p }); } });
      self.postMessage({ type: 'done', id: m.id, out: r.out, info: r.info }, r.out.map(c => c.buffer));
    } catch (err) {
      self.postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) });
    }
  }
};
