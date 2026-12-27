// Background thread for the subject finder: js/subject.wasm (tools/subject-net/net.c) running U²-Net-p.
// in: { type: 'init', wasm, model } (ArrayBuffers), then { type: 'find', id, w, h, px } (RGBA bytes, w × h, sides a multiple
// of 8). out: { type: 'ready' }, { type: 'found', id, mask } (0…255 per pixel, how much it's the subject) or { type: 'error', id, why }.
let net = null;
self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      const x = (await WebAssembly.instantiate(m.wasm, {})).instance.exports, n = m.model.byteLength, at = x.space(n);
      if (!at) throw new Error('not enough memory');
      new Uint8Array(x.memory.buffer, at, n).set(new Uint8Array(m.model));
      if (x.load(at) < 0) throw new Error('model file not understood');
      net = x; self.postMessage({ type: 'ready' });
    } else if (m.type === 'find') {
      const { w, h } = m, px = new Uint8Array(m.px), at = net.input(w, h); if (!at) throw new Error('not enough memory');
      let top = 1; for (let i = 0; i < px.length; i += 4) top = Math.max(top, px[i], px[i + 1], px[i + 2]);
      // as the network was taught: brightest = 1, then the usual photo averages taken off
      const f = new Float32Array(net.memory.buffer, at, 3 * w * h), k = 1 / top;
      for (let i = 0, j = 0; i < px.length; i += 4) { f[j++] = (px[i] * k - 0.485) / 0.229; f[j++] = (px[i + 1] * k - 0.456) / 0.224; f[j++] = (px[i + 2] * k - 0.406) / 0.225; }
      const o = new Float32Array(net.memory.buffer, net.run(), w * h), mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = Math.max(0, Math.min(255, Math.round(255 * o[i])));
      self.postMessage({ type: 'found', id: m.id, mask }, [mask.buffer]);
    }
  } catch (err) { self.postMessage({ type: 'error', id: m.id, why: String((err && err.message) || err) }); }
};
