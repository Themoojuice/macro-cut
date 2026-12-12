// Sound clean-up: pure functions, no DOM (runs in a worker and in Node tests).
//
//   cleanSound(channels, sampleRate, opts) → { out: Float32Array[], info }
//
// Steps, all optional except the first:
//   1. Mic check: phones record two mics. If one only hears hiss (e.g. covered by a lens clip), use the other one.
//   2. Bangs & knocks: find sudden hits that sound alike and die away quickly (a hammer, a door, a ball), learn
//      what one hit sounds like from the others, and take out just that, just at the hits. Speech starts are
//      also sudden and look alike for one speaker, but they keep going instead of dying away, so they are left
//      alone. With opts.teachAt (seconds) the user points at one bang and every hit like it goes.
//   3. Hiss & hum: steady background (hiss, hum, an insect chorus) learned from the quietest moments and turned
//      down, never below a floor so it stays natural.
//   4. Voice level: evens out loud and quiet bits and brings the whole thing to a standard loudness, with a
//      peak limiter so nothing clips.
// Analysis is one streaming pass (band levels, onsets, quiet-moment statistics); the clean-up is a second
// streaming pass. Memory stays small: nothing the size of the whole spectrogram is kept.

export const SOUND_DEFAULTS = { on: false, voice: true, hiss: 'low', bangs: 'auto', teachAt: null };

// ───────────── FFT (real, radix-2) ─────────────
export class RFFT {
  constructor(n) {
    this.n = n; const m = this.m = n >> 1;
    this.rev = new Uint32Array(m);
    for (let i = 0, bits = Math.log2(m); i < m; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); this.rev[i] = r; }
    this.cs = new Float64Array(m / 2); this.sn = new Float64Array(m / 2);
    for (let i = 0; i < m / 2; i++) { this.cs[i] = Math.cos(-2 * Math.PI * i / m); this.sn[i] = Math.sin(-2 * Math.PI * i / m); }
    this.wc = new Float64Array(m + 1); this.ws = new Float64Array(m + 1);
    for (let k = 0; k <= m; k++) { this.wc[k] = Math.cos(-2 * Math.PI * k / n); this.ws[k] = Math.sin(-2 * Math.PI * k / n); }
    this.zr = new Float64Array(m); this.zi = new Float64Array(m);
  }
  _fft(re, im, inv) {   // in place, length m
    const m = this.m, rev = this.rev;
    for (let i = 0; i < m; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= m; size <<= 1) {
      const half = size >> 1, step = m / size;
      for (let s = 0; s < m; s += size) {
        for (let k = 0; k < half; k++) {
          const c = this.cs[k * step], sn = inv ? -this.sn[k * step] : this.sn[k * step];
          const a = s + k, b = a + half;
          const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  // x: length n → re, im: length n/2+1
  forward(x, re, im) {
    const m = this.m, zr = this.zr, zi = this.zi;
    for (let k = 0; k < m; k++) { zr[k] = x[2 * k]; zi[k] = x[2 * k + 1]; }
    this._fft(zr, zi, false);
    for (let k = 0; k <= m; k++) {
      const a = k % m, b = (m - k) % m;
      const er = (zr[a] + zr[b]) / 2, ei = (zi[a] - zi[b]) / 2;     // even part
      const or = (zi[a] + zi[b]) / 2, oi = -(zr[a] - zr[b]) / 2;    // odd part
      re[k] = er + this.wc[k] * or - this.ws[k] * oi;
      im[k] = ei + this.wc[k] * oi + this.ws[k] * or;
    }
  }
  // re, im: length n/2+1 → x: length n
  inverse(re, im, x) {
    const m = this.m, zr = this.zr, zi = this.zi;
    for (let k = 0; k < m; k++) {
      const b = m - k;
      const er = (re[k] + re[b]) / 2, ei = (im[k] - im[b]) / 2;
      const dr = (re[k] - re[b]) / 2, di = (im[k] + im[b]) / 2;     // = W^k · O
      const or = dr * this.wc[k] + di * this.ws[k], oi = di * this.wc[k] - dr * this.ws[k];   // divide by W^k
      zr[k] = er - oi; zi[k] = ei + or;                              // E + i·O
    }
    this._fft(zr, zi, true);
    for (let k = 0; k < m; k++) { x[2 * k] = zr[k] / m; x[2 * k + 1] = zi[k] / m; }
  }
}

// ───────────── small helpers ─────────────
function quantileSorted(a, q) {   // numpy 'linear'
  const n = a.length; if (!n) return 0;
  const p = q * (n - 1), i = Math.floor(p), f = p - i;
  return i + 1 < n ? a[i] * (1 - f) + a[i + 1] * f : a[i];
}
function quantile(arr, q) { return quantileSorted(Float64Array.from(arr).sort(), q); }
function median(arr) { return quantile(arr, 0.5); }
function nth(a, lo, hi, k) {   // quickselect on a[lo..hi), returns k-th smallest (k relative to lo)
  let l = lo, r = hi - 1; k += lo;
  while (l < r) {
    const piv = a[(l + r) >> 1]; let i = l, j = r;
    while (i <= j) { while (a[i] < piv) i++; while (a[j] > piv) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
    if (k <= j) r = j; else if (k >= i) l = i; else break;
  }
  return a[k];
}
function runningMedian(x, w) {   // odd window, zero-padded at the ends like scipy.signal.medfilt
  const n = x.length, h = w >> 1, out = new Float64Array(n), win = [];
  const ins = v => { let lo = 0, hi = win.length; while (lo < hi) { const m = (lo + hi) >> 1; if (win[m] < v) lo = m + 1; else hi = m; } win.splice(lo, 0, v); };
  const del = v => { let lo = 0, hi = win.length; while (lo < hi) { const m = (lo + hi) >> 1; if (win[m] < v) lo = m + 1; else hi = m; } win.splice(lo, 1); };
  const at = i => (i < 0 || i >= n ? 0 : x[i]);
  for (let i = -h; i <= h; i++) ins(at(i));
  for (let i = 0; i < n; i++) { out[i] = win[h]; del(at(i - h)); ins(at(i + h + 1)); }
  return out;
}

// Log-spaced bands (fmin..fmax) over FFT bins; a band narrower than a bin takes the nearest bin.
function makeBands(F, sr, nfft, nb = 48, fmin = 60, fmax = 16000) {
  const lo = new Int32Array(nb), hi = new Int32Array(nb);
  for (let b = 0; b < nb; b++) {
    const e0 = fmin * Math.pow(fmax / fmin, b / nb), e1 = fmin * Math.pow(fmax / fmin, (b + 1) / nb);
    let a = Math.ceil(e0 * nfft / sr), z = Math.ceil(e1 * nfft / sr);   // bins with e0 <= f < e1
    a = Math.max(0, Math.min(F, a)); z = Math.max(0, Math.min(F, z));
    if (z <= a) { a = Math.max(0, Math.min(F - 1, Math.round(Math.sqrt(e0 * e1) * nfft / sr))); z = a + 1; }
    lo[b] = a; hi[b] = z;
  }
  // band → bin expansion: each bin takes the average of the bands that cover it
  const cover = new Float32Array(F);
  for (let b = 0; b < nb; b++) for (let k = lo[b]; k < hi[b]; k++) cover[k]++;
  return { nb, lo, hi, cover };
}
// The same bands stretched to cover every bin (below the lowest and above the highest band edge). Finding hits uses
// the plain bands; taking them out uses these, so a thud's low body (under 60 Hz) and top end go too.
function fullCover(bands, F) {
  const lo = Int32Array.from(bands.lo), hi = Int32Array.from(bands.hi), nb = bands.nb;
  lo[0] = Math.min(lo[0], 1); hi[nb - 1] = Math.max(hi[nb - 1], F);
  const cover = new Float32Array(F);
  for (let b = 0; b < nb; b++) for (let k = lo[b]; k < hi[b]; k++) cover[k]++;
  return { nb, lo, hi, cover };
}
function bandMeans(P, bands, out) {
  for (let b = 0; b < bands.nb; b++) { let s = 0; for (let k = bands.lo[b]; k < bands.hi[b]; k++) s += P[k]; out[b] = s / (bands.hi[b] - bands.lo[b]); }
}
function expandBands(v, bands, F, out) {   // v: band values → out: bins
  out.fill(0);
  for (let b = 0; b < bands.nb; b++) for (let k = bands.lo[b]; k < bands.hi[b]; k++) out[k] += v[b];
  for (let k = 0; k < F; k++) out[k] = bands.cover[k] ? out[k] / bands.cover[k] : 0;
}

// ───────────── framing ─────────────
// Frame f covers original samples [f*hop - nfft, f*hop); the signal is zero-padded by nfft on both sides.
class Framer {
  constructor(sr) {
    this.sr = sr;
    this.nfft = 2048; this.hop = 512; this.F = this.nfft / 2 + 1;
    this.fft = new RFFT(this.nfft);
    this.win = new Float64Array(this.nfft);
    for (let i = 0; i < this.nfft; i++) this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / this.nfft));
    let s = 0; for (let k = 0; k < this.nfft; k += this.hop) s += this.win[k] ** 2;   // Σ w² over overlapping frames
    this.olaNorm = 1 / s;
    this.buf = new Float64Array(this.nfft);
  }
  frames(n) { return Math.floor((n + this.nfft) / this.hop) + 1; }
  spectrum(x, f, re, im) {
    const s0 = f * this.hop - this.nfft, n = x.length, b = this.buf, w = this.win;
    for (let i = 0; i < this.nfft; i++) { const j = s0 + i; b[i] = j >= 0 && j < n ? x[j] * w[i] : 0; }
    this.fft.forward(b, re, im);
  }
  power(x, f, P, re, im) { this.spectrum(x, f, re, im); for (let k = 0; k < this.F; k++) P[k] = re[k] * re[k] + im[k] * im[k]; }
}

// ───────────── 1. which mic ─────────────
// Streaming biquads: filter state only, nothing the size of the clip is allocated.
function biquadState(c) { return { c, x1: 0, x2: 0, y1: 0, y2: 0 }; }
function bq(st, v) { const [b0, b1, b2, a1, a2] = st.c; const y = b0 * v + b1 * st.x1 + b2 * st.x2 - a1 * st.y1 - a2 * st.y2; st.x2 = st.x1; st.x1 = v; st.y2 = st.y1; st.y1 = y; return y; }
function biquad(x, b0, b1, b2, a1, a2) {
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
function rbj(type, f0, Q, sr, gainDb = 0) {
  const w = 2 * Math.PI * f0 / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * Q), A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
  else if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
  else { // high shelf
    const sq = 2 * Math.sqrt(A) * al;
    b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
    a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
export function micCheck(chans, sr) {
  if (chans.length < 2) return { use: 'both', reason: 'one channel' };
  const env = ch => {   // speech-band level every 10 ms
    const hp = biquadState(rbj('hp', 300, 0.7071, sr)), lp = biquadState(rbj('lp', 3400, 0.7071, sr));
    const w = Math.round(sr * 0.01), n = Math.floor(ch.length / w), e = new Float64Array(n);
    let tot = 0;
    for (let i = 0; i < n; i++) { let s = 0; for (let j = i * w; j < (i + 1) * w; j++) { const y = bq(lp, bq(hp, ch[j])); s += y * y; } tot += s; e[i] = 10 * Math.log10(s / w + 1e-14); }
    return { e, rms: 10 * Math.log10(tot / Math.max(1, n * w) + 1e-14) };
  };
  const a = env(chans[0]), b = env(chans[1]);
  const spread = e => { const v = Float64Array.from(e).sort(); return quantileSorted(v, 0.95) - quantileSorted(v, 0.10); };   // how much the level moves: speech ≫ hiss
  const ma = spread(a.e), mb = spread(b.e);
  let sa = 0, sb = 0, sab = 0, mA = 0, mB = 0; const n = Math.min(a.e.length, b.e.length);
  for (let i = 0; i < n; i++) { mA += a.e[i]; mB += b.e[i]; } mA /= n; mB /= n;
  for (let i = 0; i < n; i++) { const da = a.e[i] - mA, db = b.e[i] - mB; sa += da * da; sb += db * db; sab += da * db; }
  const corr = sab / Math.sqrt(sa * sb + 1e-20);
  const info = { corr: +corr.toFixed(2), spreadL: +ma.toFixed(1), spreadR: +mb.toFixed(1), rmsL: +a.rms.toFixed(1), rmsR: +b.rms.toFixed(1) };
  if (a.rms < -80 && b.rms >= -80) return { use: 'right', reason: 'left silent', ...info };
  if (b.rms < -80 && a.rms >= -80) return { use: 'left', reason: 'right silent', ...info };
  // a mic whose level hardly moves while the other one's swings with your voice is hearing mostly hiss
  if (Math.min(ma, mb) < 0.5 * Math.max(ma, mb)) return { use: ma >= mb ? 'left' : 'right', reason: 'other mic only hears hiss', ...info };
  return { use: 'both', reason: 'both mics fine', ...info };
}

// ───────────── 2. analysis pass ─────────────
function analyse(x, fr, bands, onProgress) {
  const T = fr.frames(x.length), F = fr.F, NB = bands.nb;
  const E = new Float32Array(NB * T);                       // band log-levels, frame-major
  const blk = Math.round(0.5 * fr.sr / fr.hop), nBlk = Math.max(1, Math.floor(T / blk));
  const Q = 0.12, blocksQ = new Float32Array(nBlk * F);      // per block, per bin: low quantile of log power
  const re = new Float64Array(F), im = new Float64Array(F), P = new Float64Array(F), bm = new Float64Array(NB);
  let blkBuf = new Float32Array(blk * 2 * F), inBlk = 0, b = 0;   // last block takes the remainder (up to < 2·blk)
  const flush = () => {
    const col = new Float32Array(inBlk);
    for (let k = 0; k < F; k++) {
      for (let i = 0; i < inBlk; i++) col[i] = blkBuf[i * F + k];
      col.sort(); blocksQ[b * F + k] = quantileSorted(col, Q);
    }
    b++; inBlk = 0;
  };
  for (let t = 0; t < T; t++) {
    fr.power(x, t, P, re, im);
    bandMeans(P, bands, bm);
    for (let j = 0; j < NB; j++) E[t * NB + j] = Math.log(bm[j] + 1e-14);
    for (let k = 0; k < F; k++) blkBuf[inBlk * F + k] = Math.log(P[k] + 1e-20);
    inBlk++;
    if (inBlk === blk && b < nBlk - 1) flush();
    if ((t & 1023) === 0) onProgress(t / T);
  }
  if (inBlk) flush();
  blkBuf = null;
  // steady background per block: minimum over ~3 s, lightly smoothed, back to power, bias-corrected (Q-quantile of an exponential)
  const k3 = 6, half = k3 >> 1, mins = new Float32Array(nBlk * F), sm = new Float32Array(nBlk * F);
  for (let i = 0; i < nBlk; i++) for (let k = 0; k < F; k++) {
    let m = Infinity; for (let j = i - half; j < i - half + k3; j++) { const jj = Math.max(0, Math.min(nBlk - 1, j)); const v = blocksQ[jj * F + k]; if (v < m) m = v; }
    mins[i * F + k] = m;
  }
  const bias = 0.9 / -Math.log(1 - Q);
  for (let i = 0; i < nBlk; i++) for (let k = 0; k < F; k++) {
    const a = mins[Math.max(0, i - 1) * F + k], c = mins[i * F + k], d = mins[Math.min(nBlk - 1, i + 1) * F + k];
    sm[i * F + k] = Math.exp((a + c + d) / 3) * bias;
  }
  return { T, E, steady: { blocks: sm, nBlk, blk } };
}
function steadyAt(st, F, t, out) {   // interpolate block centres
  const c = (t + 0.5) / st.blk - 0.5, i = Math.floor(c), f = c - i;
  const a = Math.max(0, Math.min(st.nBlk - 1, i)), b = Math.max(0, Math.min(st.nBlk - 1, i + 1));
  for (let k = 0; k < F; k++) out[k] = st.blocks[a * F + k] * (1 - f) + st.blocks[b * F + k] * f;
}

// ───────────── bangs: onsets, families, per-hit models ─────────────
function onsets(E, T, NB, hop, sr, thrK = 3.0) {
  const O = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    let s = 0;
    for (let j = 0; j < NB; j++) {
      const e = E[t * NB + j];
      let ref = e;
      if (t >= 3) ref = Math.max(E[(t - 1) * NB + j], E[(t - 2) * NB + j], E[(t - 3) * NB + j]);
      if (e > ref) s += e - ref;
    }
    O[t] = s / NB;
  }
  const w = (Math.floor(1.5 * sr / hop)) | 1;
  const med = runningMedian(O, w);
  const dev = new Float64Array(T); for (let t = 0; t < T; t++) dev[t] = Math.abs(O[t] - med[t]);
  const mad = runningMedian(dev, w);
  const gap = Math.max(2, Math.floor(0.04 * sr / hop));
  const cand = [];
  for (let t = 0; t < T; t++) {
    if (!(O[t] > med[t] + thrK * 1.4826 * (mad[t] + 1e-6))) continue;
    let isMax = true;
    for (let u = Math.max(0, t - gap); u <= Math.min(T - 1, t + gap); u++) if (O[u] > O[t]) { isMax = false; break; }
    if (isMax) cand.push(t);
  }
  return { cand, O };
}
function eventFeature(E, T, NB, t0, L, R) {
  const a = Math.max(0, t0 - R - 4), b = Math.max(a + 1, t0 - R);
  const pre = new Float64Array(NB);
  for (let t = a; t < b; t++) for (let j = 0; j < NB; j++) pre[j] += E[t * NB + j] / (b - a);
  const v = new Float32Array(NB * L); let n2 = 0;
  for (let j = 0; j < NB; j++) for (let i = 0; i < L; i++) {
    const t = Math.min(T - 1, t0 + i); const d = Math.max(0, E[t * NB + j] - pre[j]);
    v[j * L + i] = d; n2 += d * d;
  }
  const nrm = Math.sqrt(n2) + 1e-9; for (let i = 0; i < v.length; i++) v[i] /= nrm;
  return v;
}
function similarity(V) {
  const n = V.length, S = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    S[i * n + i] = -1;
    for (let j = i + 1; j < n; j++) { let s = 0; const a = V[i], b = V[j]; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; S[i * n + j] = S[j * n + i] = s; }
  }
  return S;
}
function recentre(S, n, idx, seed, link) {
  let mem = idx.filter(j => j === seed || S[seed * n + j] >= link);
  for (let it = 0; it < 3 && mem.length >= 2; it++) {
    let best = -Infinity, med = mem[0];
    for (const a of mem) { let s = 0; for (const c of mem) s += S[a * n + c]; if (s > best) { best = s; med = a; } }
    mem = idx.filter(j => j === med || S[med * n + j] >= link);
  }
  return mem;
}
function families(S, n, { densMin = 0.78, link = 0.7, k = 6, minSize = 4, maxFam = 4 } = {}) {
  const free = new Uint8Array(n).fill(1), fams = [];
  for (let round = 0; round < maxFam; round++) {
    const idx = []; for (let i = 0; i < n; i++) if (free[i]) idx.push(i);
    if (idx.length < minSize) break;
    const kk = Math.min(k, idx.length - 1);
    let best = -Infinity, seed = -1;
    for (const i of idx) {
      const row = idx.map(j => S[i * n + j]).sort((a, b) => b - a);
      let d = 0; for (let q = 0; q < kk; q++) d += row[q]; d /= kk;
      if (d > best) { best = d; seed = i; }
    }
    if (best < densMin) break;
    const mem = recentre(S, n, idx, seed, link);
    if (mem.length < minSize) { free[seed] = 0; round--; if (!idx.some(i => free[i] && i !== seed)) break; continue; }
    fams.push(mem); for (const j of mem) free[j] = 0;
  }
  return fams;
}
function hitDecay(E, T, NB, t, R, a85, a150) {
  let num = 0, den = 0;
  for (let j = 0; j < NB; j++) {
    let pk = -Infinity; for (let u = Math.max(0, t - R); u < Math.min(T, t + 3); u++) pk = Math.max(pk, E[u * NB + j]);
    let later = pk;
    if (t + a150 <= T) { later = 0; for (let u = t + a85; u < t + a150; u++) later += E[u * NB + j]; later /= (a150 - a85); }
    const p0 = Math.max(0, t - R - 5), p1 = Math.max(1, t - R); let pre = 0; for (let u = p0; u < p1; u++) pre += E[u * NB + j]; pre /= (p1 - p0);
    const w = Math.max(0, pk - pre); num += w * (later - pk); den += w;
  }
  return den > 0 ? (num / den) * 4.343 : 0;
}
// Rhythm: for a period P, the share of hits that have another hit P before or after them (± a little). Bangs from
// hammering, a ball, a machine keep a beat; a voice starting words doesn't. Returns the best period and its score,
// with the score you'd get by chance from this many hits at random times subtracted.
function rhythm(times, dur) {
  const t = Float64Array.from(times).sort(), m = t.length;
  if (m < 4) return { P: 0, score: 0, excess: 0 };
  const rate = m / Math.max(1, dur);
  const has = (i, d, w) => {   // any hit within [t_i + d - w, t_i + d + w]?
    let lo = 0, hi = m; const x = t[i] + d - w; while (lo < hi) { const md = (lo + hi) >> 1; if (t[md] < x) lo = md + 1; else hi = md; }
    return lo < m && t[lo] <= t[i] + d + w && lo !== i;
  };
  let best = { P: 0, score: 0, excess: -1 };
  for (let P = 0.3; P <= 3.0; P *= 1.01) {
    const w = Math.max(0.03, 0.05 * P);
    let c = 0; for (let i = 0; i < m; i++) if (has(i, P, w) || has(i, -P, w)) c++;
    const score = c / m, chance = 1 - Math.exp(-rate * 4 * w);
    if (score - chance > best.excess) best = { P, score, excess: score - chance };
  }
  return best;
}
function onBeat(times, i, P) {   // a hit with a neighbour 1 or 2 beats away
  const w = Math.max(0.03, 0.06 * P);
  for (const k of [1, 2]) for (const sgn of [-1, 1]) { const x = times[i] + sgn * k * P; for (let j = 0; j < times.length; j++) if (j !== i && Math.abs(times[j] - x) <= w) return true; }
  return false;
}
function pearson(a, b) {
  const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return sab / Math.sqrt(saa * sbb + 1e-30);
}
function patchE(E, NB, t0, len) { const v = new Float64Array(NB * len); for (let i = 0; i < len; i++) for (let j = 0; j < NB; j++) v[j * len + i] = E[(t0 + i) * NB + j]; return v; }

// Builds per-hit models: for frame t of hit h, removable power per bin = min(max(P − pre_h, 0), cap_h(t)).
function findBangs(x, fr, bands, A, opts, rbands = bands) {
  const { T, E } = A, NB = bands.nb, F = fr.F, hop = fr.hop, sr = fr.sr;
  const R = Math.ceil(fr.nfft / hop / 2), featL = Math.max(4, Math.floor(0.085 * sr / hop));
  const Lp = Math.floor(0.5 * sr / hop) + R, K = 8, capGain = Math.pow(10, 4.5 / 10);
  const a85 = Math.round(0.085 * sr / hop), a150 = Math.round(0.15 * sr / hop);
  const { cand: cAll, O } = onsets(E, T, NB, hop, sr, opts.teachAt != null ? 2.0 : 3.0);
  const cand = cAll.filter(t => t - R - 6 >= 0 && t + featL <= T);
  const out = { hits: [], families: [], candidates: cand.length, Lp, R };
  if (cand.length < 3) return out;
  const n = cand.length;
  const V = cand.map(t => eventFeature(E, T, NB, t, featL, R));
  const S = similarity(V);
  let fams = [];
  if (opts.teachAt != null) {
    // the user says "this is the banging": nearest strong onset to that moment seeds the family
    // you pause just after you hear it, so look mostly back (0.7 s) and a little ahead (0.2 s); a hit that dies away wins over a word starting
    const tf = Math.round((opts.teachAt * sr + fr.nfft) / hop), back = Math.round(0.7 * sr / hop), ahead = Math.round(0.2 * sr / hop);
    let seed = -1, bestScore = -Infinity;
    for (let i = 0; i < n; i++) {
      if (cand[i] < tf - back || cand[i] > tf + ahead) continue;
      const score = O[cand[i]] + (hitDecay(E, T, NB, cand[i], R, a85, a150) <= -6.5 ? 10 : 0);
      if (score > bestScore) { bestScore = score; seed = i; }
    }
    if (seed < 0) { out.teach = 'no hit there'; return out; }
    const all = [...Array(n).keys()];
    // look-alikes of the chosen hit that also die away about as fast (a voice starting a word keeps going)
    const dSeed = hitDecay(E, T, NB, cand[seed], R, a85, a150);
    const mem = recentre(S, n, all, seed, 0.7).filter(i => i === seed || hitDecay(E, T, NB, cand[i], R, a85, a150) <= Math.max(-3, dSeed + 5));
    out.teach = { seedT: +((cand[seed] * hop - fr.nfft) / sr).toFixed(2), found: mem.length, decay: +dSeed.toFixed(1) };
    if (mem.length >= 3) fams = [mem];
  } else {
    // a family is banging if its hits die away fast and keep a beat (or die away very fast);
    // inside it, a member stays if it dies away like a hit or sits on the beat
    const dur = (T * hop) / sr, tOf = i => (cand[i] * hop - fr.nfft) / sr;
    for (const fam of families(S, n)) {
      const dec = fam.map(i => hitDecay(E, T, NB, cand[i], R, a85, a150)), d = median(dec);
      const times = fam.map(tOf), rh = rhythm(times, dur), beat = rh.score >= 0.5 && rh.excess >= 0.35;
      const kept = d <= -6.5 && (beat || d <= -10);
      let mem = fam;
      if (kept) mem = fam.filter((_, a) => beat ? onBeat(times, a, rh.P) && dec[a] <= -3 : dec[a] <= -6);
      out.families.push({ n: fam.length, decay: +d.toFixed(1), beat: beat ? +rh.P.toFixed(2) : null, beatScore: +rh.score.toFixed(2), kept, used: kept ? mem.length : 0 });
      if (kept && mem.length >= 4) fams.push(mem);
    }
  }
  const re = new Float64Array(F), im = new Float64Array(F), P = new Float64Array(F), bm = new Float64Array(NB);
  for (const fam of fams) {
    const m = fam.length;
    // align every hit on the family's most typical one
    let mi = 0, bestS = -Infinity;
    for (let a = 0; a < m; a++) { let s = 0; for (let c = 0; c < m; c++) s += S[fam[a] * n + fam[c]]; if (s > bestS) { bestS = s; mi = a; } }
    const ts = fam.map(i => cand[i]);
    const ref = patchE(E, NB, ts[mi] - R, featL + R);
    for (let a = 0; a < m; a++) {
      let best = ts[a], bc = -Infinity;
      for (let d = -2; d <= 2; d++) {
        const u = ts[a] + d; if (u - R < 0 || u + featL > T) continue;
        const c = pearson(patchE(E, NB, u - R, featL + R), ref); if (c > bc) { bc = c; best = u; }
      }
      ts[a] = best;
    }
    // what each hit adds over what was there just before it: per bin (pre) and per band over the hit (Ab)
    const pres = [], Abs = [];
    for (let a = 0; a < m; a++) {
      const s = ts[a] - R, p0 = Math.max(0, s - 6), p1 = Math.max(p0 + 1, s), np = p1 - p0;
      const cols = new Float64Array(np * F);
      for (let u = p0; u < p1; u++) { fr.power(x, u, P, re, im); cols.set(P, (u - p0) * F); }
      const pre = new Float32Array(F), col = new Float64Array(np);
      for (let k = 0; k < F; k++) { for (let i = 0; i < np; i++) col[i] = cols[i * F + k]; col.sort(); pre[k] = quantileSorted(col, 0.5); }
      const Ab = new Float32Array(NB * Lp);
      for (let i = 0; i < Lp; i++) {
        const u = s + i; if (u < 0 || u >= T) continue;
        fr.power(x, u, P, re, im);
        for (let k = 0; k < F; k++) P[k] = Math.max(0, P[k] - pre[k]);
        bandMeans(P, rbands, bm);
        for (let j = 0; j < NB; j++) Ab[j * Lp + i] = bm[j];
      }
      pres.push(pre); Abs.push(Ab);
    }
    // per hit: typical shape from its K closest look-alikes (median, a frame of timing slack), fitted to this hit's own level
    const tmp = new Float64Array(K);
    for (let a = 0; a < m; a++) {
      const nb = [];
      const order = [...Array(m).keys()].filter(c => c !== a).sort((p, q) => S[fam[a] * n + fam[q]] - S[fam[a] * n + fam[p]]);
      for (let q = 0; q < Math.min(K, order.length); q++) nb.push(order[q]);
      const Tb0 = new Float32Array(NB * Lp);
      for (let i = 0; i < NB * Lp; i++) { for (let q = 0; q < nb.length; q++) tmp[q] = Abs[nb[q]][i]; Tb0[i] = quantileSorted(tmp.subarray(0, nb.length).sort(), 0.5); }
      const Tb = new Float32Array(NB * Lp);
      for (let j = 0; j < NB; j++) for (let i = 0; i < Lp; i++) {
        let v = Tb0[j * Lp + i]; if (i > 0) v = Math.max(v, Tb0[j * Lp + i - 1]); if (i < Lp - 1) v = Math.max(v, Tb0[j * Lp + i + 1]);
        Tb[j * Lp + i] = v;
      }
      const thr = quantile(Tb, 0.9), ratios = [];
      for (let i = 0; i < NB * Lp; i++) if (Tb[i] > thr) ratios.push(Abs[a][i] / (Tb[i] + 1e-20));
      const g = ratios.length ? Math.min(3, Math.max(0.3, median(ratios))) : 1;
      for (let i = 0; i < NB * Lp; i++) Tb[i] *= g * capGain;
      out.hits.push({ s: ts[a] - R, pre: pres[a], cap: Tb, t: (ts[a] * hop - fr.nfft) / sr });
    }
  }
  out.hits.sort((p, q) => p.s - q.s);
  return out;
}

// ───────────── 4. voice level ─────────────
// K-weighted energy (BS.1770) per 100 ms step, all channels summed, in one streaming pass. 400 ms blocks = 4 steps.
function kSteps(chans, sr, gains = null) {
  const st = Math.round(0.1 * sr), n = chans[0].length, ns = Math.floor(n / st), e = new Float64Array(ns);
  for (const ch of chans) {
    const a = biquadState(rbj('shelf', 1681.97, 0.7072, sr, 4.0)), b = biquadState(rbj('hp', 38.13, 0.5003, sr));
    for (let k = 0; k < ns; k++) { let s = 0; for (let i = k * st; i < (k + 1) * st; i++) { const y = bq(b, bq(a, gains ? ch[i] * gains[i] : ch[i])); s += y * y; } e[k] += s; }
  }
  return { e, st };
}
function blocksFrom(steps) {
  const { e, st } = steps, nb = Math.max(0, e.length - 3), z = new Float64Array(nb);
  for (let b = 0; b < nb; b++) z[b] = (e[b] + e[b + 1] + e[b + 2] + e[b + 3]) / (4 * st);
  return { z, st, bl: 4 * st };
}
function gatedLoudness(z) {
  const L = v => -0.691 + 10 * Math.log10(v + 1e-20);
  let s = 0, c = 0; for (const v of z) if (L(v) > -70) { s += v; c++; }
  if (!c) return -70;
  const rel = L(s / c) - 10; s = 0; c = 0;
  for (const v of z) if (L(v) > -70 && L(v) > rel) { s += v; c++; }
  return c ? L(s / c) : -70;
}
export function integratedLoudness(chans, sr) { return gatedLoudness(blocksFrom(kSteps(chans, sr)).z); }
function levelVoice(chans, sr, target = -16) {
  const { z, st, bl } = blocksFrom(kSteps(chans, sr)), Lin = gatedLoudness(z);
  if (Lin <= -69) return { Lin, Lout: Lin, gainDb: 0 };
  // gentle levelling: halve-ish the distance of each 0.4 s stretch from the clip's own loudness (speech only)
  const nb = z.length, d = new Float64Array(nb), ratio = 2.5;
  for (let b = 0; b < nb; b++) {
    const l = -0.691 + 10 * Math.log10(z[b] + 1e-20);
    const lv = Math.max(l, Lin - 12);   // quieter than that is pauses / background: don't chase it up
    d[b] = Math.max(-6, Math.min(8, (Lin - lv) * (1 - 1 / ratio)));
  }
  // smooth: gain comes down fast (60 ms), goes up slowly (400 ms), at the block step
  const dn = Math.exp(-stepT(st, sr) / 0.06), up = Math.exp(-stepT(st, sr) / 0.4);
  for (let b = 1; b < nb; b++) d[b] = d[b] < d[b - 1] ? d[b - 1] * dn + d[b] * (1 - dn) : d[b - 1] * up + d[b] * (1 - up);
  for (let b = nb - 2; b >= 0; b--) d[b] = Math.min(d[b], d[b + 1] * dn + d[b] * (1 - dn));   // start coming down before a loud bit
  const n = chans[0].length, gl = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = (i - bl / 2) / st, b = Math.floor(c), f = c - b;
    const v = nb ? (b < 0 ? d[0] : b >= nb - 1 ? d[nb - 1] : d[b] * (1 - f) + d[b + 1] * f) : 0;
    gl[i] = Math.pow(10, v / 20);
  }
  const L1 = gatedLoudness(blocksFrom(kSteps(chans, sr, gl)).z);   // loudness after levelling, without making a levelled copy
  const lev = chans;   // fresh arrays from cleanSound: level in place
  for (const c of lev) for (let i = 0; i < n; i++) c[i] *= gl[i];
  const g0 = Math.pow(10, Math.min(30, target - L1) / 20);
  for (const y of lev) for (let i = 0; i < n; i++) y[i] *= g0;
  const ceil = Math.pow(10, -1 / 20);
  limit(lev, sr, ceil);
  let Lout = integratedLoudness(lev, sr), extra = 0;
  // the limiter can pull a peaky clip a dB or so under the target: make that up once (at most 3 dB more limiting)
  if (target - Lout > 0.3) {
    extra = Math.min(3, target - Lout);
    const g1 = Math.pow(10, extra / 20);
    for (const y of lev) for (let i = 0; i < n; i++) y[i] *= g1;
    limit(lev, sr, ceil);
    Lout = integratedLoudness(lev, sr);
  }
  return { Lin, Lout, gainDb: +(20 * Math.log10(g0) + extra).toFixed(1), out: lev };
}
const stepT = (st, sr) => st / sr;
// Peak limiter: gain never above ceiling/|x| at any sample; reductions start 5 ms early and recover over ~80 ms.
// One streaming pass (running minimum over ±5 ms with a monotonic queue, release, ±2.5 ms average), in place.
function limit(chans, sr, ceil) {
  const n = chans[0].length, La = Math.round(0.005 * sr), half = La >> 1, W = 2 * La + 1, A = 2 * half + 1;
  const rAt = i => { if (i < 0 || i >= n) return 1; let p = 0; for (const c of chans) { const v = Math.abs(c[i]); if (v > p) p = v; } return p > ceil ? ceil / p : 1; };
  const qi = new Int32Array(W + 1), qv = new Float32Array(W + 1); let qh = 0, qt = 0;   // ring deque of (index, r), increasing r
  const ring = new Float32Array(A); let sum = 0;
  const rel = 1 - Math.exp(-1 / (0.08 * sr));
  let ms = 1;
  for (let i = -La; i < n + La + half + 1; i++) {
    // window [i - 2La, i] → centred minimum for sample j = i - La
    const v = rAt(i);
    while (qt !== qh && qv[(qt - 1 + W + 1) % (W + 1)] >= v) qt = (qt - 1 + W + 1) % (W + 1);
    qi[qt] = i; qv[qt] = v; qt = (qt + 1) % (W + 1);
    while (qi[qh] < i - 2 * La) qh = (qh + 1) % (W + 1);
    const j = i - La; if (j < -half) continue;
    const m = qv[qh];
    ms = Math.min(m, ms + (1 - ms) * rel);
    sum += ms - ring[(j + half + A) % A]; ring[(j + half + A) % A] = ms;   // ring holds ms for j-2·half..j
    const k = j - half;   // average over [k - half, k + half] is complete
    if (k >= 0 && k < n) { const g = Math.min(sum / A, rAt(k)); if (g < 1) for (const c of chans) c[k] *= g; }
  }
}

// ───────────── main ─────────────
const HISS = { off: null, low: { over: 1.0, floorDb: -10 }, high: { over: 1.5, floorDb: -18 } };

export function cleanSound(chans, sr, opts = {}, onProgress = () => {}) {
  const o = { ...SOUND_DEFAULTS, ...opts };
  const t0 = Date.now(), info = { sampleRate: sr };
  // 1. mic
  const mic = micCheck(chans, sr); info.mic = mic;
  const outCh = mic.use === 'left' ? [chans[0]] : mic.use === 'right' ? [chans[1]] : chans;
  let x = outCh[0];
  if (outCh.length > 1) { x = new Float32Array(outCh[0].length); for (let i = 0; i < x.length; i++) for (const c of outCh) x[i] += c[i] / outCh.length; }
  const n = x.length;
  const fr = new Framer(sr), F = fr.F, bands = makeBands(F, sr, fr.nfft), rbands = fullCover(bands, F);
  const hiss = HISS[o.hiss] || null, doBangs = o.bangs !== 'off' || o.teachAt != null;
  let A = null, B = { hits: [] };
  if (hiss || doBangs) {
    A = analyse(x, fr, bands, p => onProgress(0.05 + 0.4 * p));
    if (doBangs) B = findBangs(x, fr, bands, A, o, rbands);
    onProgress(0.5);
  }
  info.bangs = { removed: B.hits.length, families: B.families, candidates: B.candidates, teach: B.teach, times: B.hits.map(h => +h.t.toFixed(2)) };
  // 3. clean-up pass: per frame, a gain per bin (bangs × hiss), applied to every output channel
  let res = outCh.map(c => c);
  if (A && (B.hits.length || hiss || o._stft)) {
    const T = A.T, NB = bands.nb, Lp = B.Lp || 0;
    const outs = outCh.map(() => new Float32Array(n + 2 * fr.nfft));
    const re = new Float64Array(F), im = new Float64Array(F), P = new Float64Array(F), G = new Float64Array(F);
    const Nst = new Float64Array(F), Pprev = new Float64Array(F), Gprev = new Float64Array(F).fill(1);
    const Nb = new Float64Array(F), capB = new Float32Array(NB), capF = new Float32Array(F), tmp = new Float64Array(fr.nfft);
    const bangFloor = Math.pow(10, -30 / 20), alpha = 0.96;
    const cre = outCh.map(() => new Float64Array(F)), cim = outCh.map(() => new Float64Array(F));
    let h0 = 0;
    for (let t = 0; t < T; t++) {
      if (outCh.length === 1) { fr.spectrum(outCh[0], t, cre[0], cim[0]); for (let k = 0; k < F; k++) P[k] = cre[0][k] ** 2 + cim[0][k] ** 2; }
      else { for (let c = 0; c < outCh.length; c++) fr.spectrum(outCh[c], t, cre[c], cim[c]); fr.power(x, t, P, re, im); }
      G.fill(1);
      if (B.hits.length) {
        while (h0 < B.hits.length && B.hits[h0].s + Lp <= t) h0++;
        Nb.fill(0); let any = false;
        for (let h = h0; h < B.hits.length && B.hits[h].s <= t; h++) {
          const hit = B.hits[h], i = t - hit.s; if (i < 0 || i >= Lp) continue;
          for (let j = 0; j < NB; j++) capB[j] = hit.cap[j * Lp + i];
          expandBands(capB, rbands, F, capF);
          for (let k = 0; k < F; k++) { const v = Math.min(Math.max(0, P[k] - hit.pre[k]), capF[k]); if (v > Nb[k]) Nb[k] = v; }
          any = true;
        }
        if (any) for (let k = 0; k < F; k++) G[k] = Math.max(bangFloor, Math.max(0, 1 - Nb[k] / (P[k] + 1e-20)));
      }
      if (hiss) {
        steadyAt(A.steady, F, t, Nst);
        const fl = Math.pow(10, hiss.floorDb / 20);
        for (let k = 0; k < F; k++) {
          const N = Nst[k] * hiss.over + 1e-20, gam = P[k] / N;
          const xi = alpha * (Gprev[k] * Gprev[k] * Pprev[k]) / N + (1 - alpha) * Math.max(gam - 1, 0);
          const g = Math.max(fl, xi / (1 + xi));
          Gprev[k] = g; Pprev[k] = P[k]; G[k] *= g;
        }
      }
      for (let c = 0; c < outCh.length; c++) {
        const r = cre[c], i2 = cim[c];
        for (let k = 0; k < F; k++) { r[k] *= G[k]; i2[k] *= G[k]; }
        fr.fft.inverse(r, i2, tmp);
        const o0 = t * fr.hop, ob = outs[c];
        for (let i = 0; i < fr.nfft; i++) ob[o0 + i] += tmp[i] * fr.win[i] * fr.olaNorm;
      }
      if ((t & 1023) === 0) onProgress(0.5 + 0.4 * t / T);
    }
    res = outs.map(ob => ob.subarray(fr.nfft, fr.nfft + n));   // views: no copy (the buffers travel back whole)
  } else res = outCh.map(c => c.slice());
  onProgress(0.92);
  // 4. level
  if (o.voice) { const lv = levelVoice(res, sr); res = lv.out || res; info.level = { inLUFS: +lv.Lin.toFixed(1), outLUFS: +lv.Lout.toFixed(1), gainDb: lv.gainDb }; }
  info.ms = Date.now() - t0;
  onProgress(1);
  return { out: res, info };
}
