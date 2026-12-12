// Node: FFT vs direct DFT, analysis/resynthesis is transparent, and cleanSound on PCM files.
// usage: node test/sound.test.mjs                       (self-checks)
//        node test/sound.test.mjs in.f32 ch out.f32 '{"bangs":"auto"}'   (in: interleaved float32, ch channels; out: mono/stereo planar → interleaved)
import fs from 'node:fs';
import { RFFT, cleanSound } from '../js/sound.js';
const args = process.argv.slice(2);
if (!args.length) {
  let fails = 0; const check = (name, ok, d = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (d ? ': ' + d : '')); if (!ok) fails++; };
  // FFT
  const n = 64, f = new RFFT(n), x = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1) + (i % 5) * 0.1);
  const re = new Float64Array(n / 2 + 1), im = new Float64Array(n / 2 + 1); f.forward(x, re, im);
  let err = 0;
  for (let k = 0; k <= n / 2; k++) { let a = 0, b = 0; for (let t = 0; t < n; t++) { a += x[t] * Math.cos(2 * Math.PI * k * t / n); b -= x[t] * Math.sin(2 * Math.PI * k * t / n); } err = Math.max(err, Math.abs(a - re[k]), Math.abs(b - im[k])); }
  check('real FFT matches direct DFT', err < 1e-9, err.toExponential(2));
  const y = new Float64Array(n); f.inverse(re, im, y); let e2 = 0; for (let i = 0; i < n; i++) e2 = Math.max(e2, Math.abs(y[i] - x[i]));
  check('inverse FFT gives the signal back', e2 < 1e-9, e2.toExponential(2));
  // transparency: no bangs, hiss off, voice off → output equals input
  const sr = 48000, N = sr * 3, s = new Float32Array(N);
  for (let i = 0; i < N; i++) s[i] = 0.1 * Math.sin(2 * Math.PI * 220 * i / sr) * (1 + Math.sin(i / 3000)) + 0.01 * (Math.random() - 0.5);
  const r0 = cleanSound([s], sr, { voice: false, hiss: 'off', bangs: 'off' });
  let e3 = 0; for (let i = 0; i < N; i++) e3 = Math.max(e3, Math.abs(r0.out[0][i] - s[i]));
  check('everything off: output is the input', e3 === 0, String(e3));
  // the full STFT path with a unity gain: force it by asking for hiss on a signal whose steady floor makes gain ≈ 1 is not exact;
  // instead check the frame/overlap-add maths directly with bangs on a signal that has no bangs (no hits → gain 1)
  const r1 = cleanSound([s], sr, { voice: false, hiss: 'off', bangs: 'auto' });
  let e4 = 0; for (let i = 0; i < N; i++) e4 = Math.max(e4, Math.abs(r1.out[0][i] - s[i]));
  check('bang search on a clip without bangs leaves it alone', r1.info.bangs.removed === 0 && e4 < 1e-6, `${r1.info.bangs.removed} hits, max diff ${e4.toExponential(2)}`);
  const r2 = cleanSound([s, s.map(v => v * 0.5)], sr, { voice: false, hiss: 'off', bangs: 'auto', _stft: true });
  let e5 = 0; for (let i = 0; i < N; i++) e5 = Math.max(e5, Math.abs(r2.out[0][i] - s[i]), Math.abs(r2.out[1][i] - 0.5 * s[i]));
  check('analysis → resynthesis with no change is transparent (stereo kept)', r2.out.length === 2 && e5 < 1e-6, `max diff ${e5.toExponential(2)}, mic ${r2.info.mic.use}`);
  process.exit(fails ? 1 : 0);
}
const [inp, chs, out, optStr = '{}'] = args;
const C = +chs, buf = fs.readFileSync(inp), all = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
const n = all.length / C, chans = [...Array(C)].map((_, c) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = all[i * C + c]; return a; });
const opts = JSON.parse(optStr);
const t0 = performance.now();
const r = cleanSound(chans, 48000, opts);
const ms = performance.now() - t0;
const oc = r.out.length, o = new Float32Array(n * oc);
for (let c = 0; c < oc; c++) for (let i = 0; i < n; i++) o[i * oc + c] = r.out[c][i];
fs.writeFileSync(out, Buffer.from(o.buffer));
console.log(JSON.stringify({ ms: Math.round(ms), audioS: +(n / 48000).toFixed(2), outChannels: oc, info: r.info }));
