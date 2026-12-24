// Flicker stripes (pure maths, no DOM, no GPU; used by the motion worker and the app).
//
// A light that flickers (a torch's driver, LED room lighting) and a rolling shutter (the sensor reads its rows one
// after another) leave bright and dark stripes across the picture that drift up or down. They are a rigid wave: the
// same spacing in every frame, drifting at a nearly steady speed, the same depth in every colour. So instead of
// guessing frame by frame, MacroCut measures that wave over the whole clip and divides it out.
//
//   brightness gain of sensor row u (0 = first row read, 1 = last) at time t:   g = exp(h)
//   h(u, t) = Σ_m  a_m(t)·cos(2πm(F·u + ν·t)) − b_m(t)·sin(2πm(F·u + ν·t))
//
// F = stripes per picture height (along the sensor's rows), ν = how fast they drift (cycles per second, the sign is
// the direction), a_m + i·b_m = strength and phase of harmonic m, slowly changing (a cubic spline with a knot every
// second: it follows the light's frequency wandering and the phone changing its exposure).
//
// Measured on the small greyscale frames the shake measurement reads anyway: line each frame up with the one before
// (the tracker's camera), and per sensor row take the median of log(brightness now / brightness before) over the
// pixels that are neither black nor blown. Rows don't move with the picture, so those row profiles are
//   r_k(u) = h(u, t_k) − h(u + δ_k, t_{k−1}) + an offset for the whole frame
// (δ_k: how far the picture moved along the sensor rows, because the previous frame was moved to line it up).
// Stripes are found as the strongest peak of the profiles' 2-D spectrum (rows × time), sharpened by search, then
// a(t), b(t) come from one linear least-squares fit. Three more profiles split by brightness give how deep the
// stripes are in dark, middle and bright tones (the phone's tone curve), so the correction follows it.
//
// The correction itself (js/gpu.js FS_DEBAND): out = (c + 1/255)·exp(−s(luma)·h(u, t)) − 1/255 on every channel,
// applied to each decoded frame before anything else sees it.

import { BINS, EDGES, EV_N, LINK, QUANT, frameStep } from './expo.js';
import { compose, invert, apply } from './core.js';

export const BAND_V = 1;
// Points of a picture's brightness spread (0…255), from every step-th pixel. qs: shares, 0…1, rising.
function quantiles(g, qs, step) {
  const c = new Uint32Array(256), out = new Float32Array(qs.length); let n = 0, acc = 0, v = 0;
  for (let i = 0; i < g.length; i += step) { c[g[i] | 0]++; n++; }
  for (let j = 0; j < qs.length; j++) { while (v < 255 && acc + c[v] < qs[j] * n) acc += c[v++]; out[j] = v + (qs[j] * n - acc) / Math.max(1, c[v]); }
  return out;
}
const MOVING = 0.025;                // exposure change between two frames that counts as moving (log; about 2 stops a second). Lower drops too much evidence
const FINDS = 200;                   // searches for a lost view per clip, at most (tens of ms each)
const KEYS = 10, KEY_VIEW = 0.55, KEY_ZOOM = 1.3, KEY_FIT = 0.15;   // reference frames for the exposure: how many are kept, and when one still counts (link)
const RIM = 0.6;                     // exposure is judged inside this (squared) radius; 1 = touching the frame's sides
let LIN = null, ENC = null;          // brightness ↔ light tables for patches()
const HB = 128, HR = 0.25;          // per-row histograms for the medians: 128 bins over ±0.25 (natural-log ratio)
const SCALE = 8192, NONE = -32768;  // profiles are kept as Int16: value × 8192, NONE = no data in that row
const LO = 25, HI = 245;            // pixels used: neither near black nor near blown (0…255)
const BIN_EDGES = [70, 140];        // brightness split: dark < 70 ≤ mid < 140 ≤ bright
export const TONE_N = 16;           // tone-scale lookup entries over 0…1

// Which way the sensor's rows run in a picture that is `q` quarter turns (clockwise) from the sensor's own
// orientation: returns u (0…1 along the rows) for picture coordinates x, y in 0…1 (y down).
export const codedU = (q, x, y) => [y, 1 - x, 1 - y, x][q & 3];

// ── per-frame measurement ──
export class BandProbe {
  // w × h: the analysis frame (display orientation). q: the clip's rotation in quarter turns (display vs sensor).
  constructor(w, h, q = 0, { edge = 0.08 } = {}) {
    this.w = w; this.h = h; this.q = q & 3; this.edge = edge;
    this.n = (this.q & 1) ? w : h;                 // samples along the sensor's rows
    this.nb = Math.max(8, this.n >> 2);            // coarser rows for the brightness-split profiles
    this.len = this.n + 3 * this.nb;
    this.hist = new Uint16Array(this.len * HB);
    this.cnt = new Uint32Array(this.len);
    const N = w * h, row = new Uint16Array(N), brow = new Uint16Array(N);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const r = [y, w - 1 - x, h - 1 - y, x][this.q];
      row[y * w + x] = r; brow[y * w + x] = Math.min(this.nb - 1, Math.floor(r * this.nb / this.n));
    }
    this.row = row; this.brow = brow;
    this.prev = null; this.prevC = null; this.prevOk = false;
    this.finds = 0; this.k = -1; this.keys = []; this.key = null;   // reference frames for the exposure: { k, C, pat }
    this.lg = new Float32Array(256); for (let v = 0; v < 256; v++) this.lg[v] = Math.log(v + 1);
  }
  // gray: Uint8Array | Float32Array (0…255), C: the tracker's camera for this frame ([a, b, tx, ty], frame → world,
  // height-normalised units) or null, ok: whether the tracker trusted it.
  // Returns { prof: Int16Array(len) | null, shift: δ (fraction of the sensor's rows) | NaN, glow: [cx, cy, glow, dark],
  // ev: EV_N numbers (js/expo.js: brightness change since the frame before, per brightness range, and overall) }.
  push(gray, C, ok = true) {
    const { w, h } = this, N = w * h;
    // ── glow and darkness (for "steady on a black background"): brightness-weighted centre of the glowing parts ──
    let sw = 0, sx = 0, sy = 0, dark = 0;
    for (let y = 0, i = 0; y < h; y++) {
      let rw = 0, rx = 0;
      for (let x = 0; x < w; x++, i++) {
        const v = gray[i];
        if (v < 20) dark++;
        const g = v - LO; if (g > 0) { rw += g; rx += g * x; }
      }
      sw += rw; sx += rx; sy += rw * y;
    }
    const glow = sw > 0 ? [((sx / sw + 0.5) - w / 2) / h, ((sy / sw + 0.5) - h / 2) / h, sw / (N * 230), dark / N] : [NaN, NaN, 0, dark / N];
    // ── stripes: row profile of log(now / before), the previous frame lined up on this one ──
    let prof = null, shift = NaN, ev = null;
    const pat = this.patches(gray); this.k++;
    const prev = this.prev, pc = this.prevC;
    if (prev && pc && C && (ok || this.prevOk)) {
      const rel = compose(invert(pc), C);   // this frame's (normalised) point → where it was in the previous frame
      const a = rel[0], b = rel[1];
      // previous-frame pixel = A·(x, y) + t, in pixels
      const tx = rel[2] * h + w / 2 - 0.5, ty = rel[3] * h + h / 2 - 0.5;
      const ox = -(w / 2 - 0.5) / h, oy = -(h / 2 - 0.5) / h;   // pixel (0, 0) in normalised units
      const X0 = (a * ox - b * oy) * h + tx, Y0 = (b * ox + a * oy) * h + ty;
      const dXx = a, dYx = b, dXy = -b, dYy = a;   // per pixel step in x and in y
      ev = ok && this.prevOk ? this.exposureStep(pat, this.prevPat, [a, -b, b, a, X0, Y0]) : this.refind(pat, gray);
      const hist = this.hist, cnt = this.cnt, row = this.row, brow = this.brow, lg = this.lg, n = this.n, nb = this.nb, edge = this.edge;
      hist.fill(0); cnt.fill(0);
      const k = HB / (2 * HR);
      for (let y = 0, i = 0; y < h; y++) {
        let X = X0 + dXy * y, Y = Y0 + dYy * y;
        for (let x = 0; x < w; x++, i++, X += dXx, Y += dYx) {
          const v = gray[i];
          if (v < LO || v > HI || X < 0 || Y < 0 || X >= w - 1 || Y >= h - 1 || x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
          // edges: a fraction of a pixel of misalignment there swamps the stripes; flat areas carry them cleanly
          if (edge > 0 && Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + w] - gray[i - w]) > edge * v) continue;
          const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, j = yi * w + xi;
          const p = (prev[j] * (1 - fx) + prev[j + 1] * fx) * (1 - fy) + (prev[j + w] * (1 - fx) + prev[j + w + 1] * fx) * fy;
          if (p < LO || p > HI) continue;
          const d = lg[v] - Math.log(p + 1);
          let bin = Math.floor((d + HR) * k); if (bin < 0) bin = 0; else if (bin >= HB) bin = HB - 1;
          const r = row[i]; hist[r * HB + bin]++; cnt[r]++;
          const m = v > p ? v : p, s = m < BIN_EDGES[0] ? 0 : m < BIN_EDGES[1] ? 1 : 2, rb = n + s * nb + brow[i];
          hist[rb * HB + bin]++; cnt[rb]++;
        }
      }
      prof = new Int16Array(this.len);
      const minAll = Math.max(20, Math.round(0.03 * ((this.q & 1) ? h : w))), minBin = Math.max(12, Math.round(minAll / 2));
      let good = 0;
      for (let r = 0; r < this.len; r++) {
        const c = cnt[r], need = r < n ? minAll : minBin;
        if (c < need) { prof[r] = NONE; continue; }
        // interquartile mean (the middle half of the values): robust to misaligned edges like a median, but it
        // doesn't stick to whole brightness levels the way a median does in dark, flat, compressed areas
        const base = r * HB, q1 = c / 4, q3 = 3 * c / 4; let acc = 0, sum = 0;
        for (let bi = 0; bi < HB && acc < q3; bi++) {
          const hv = hist[base + bi]; if (!hv) continue;
          const lo = Math.max(acc, q1), hi = Math.min(acc + hv, q3);
          if (hi > lo) sum += (hi - lo) * ((bi + 0.5) / k - HR);
          acc += hv;
        }
        const med = sum / (q3 - q1);
        prof[r] = Math.max(-32767, Math.min(32767, Math.round(med * SCALE)));
        if (r < n) good++;
      }
      // While the exposure moves, bright and dark rows change by different amounts, and that can pass for stripes: such a
      // pair of frames says nothing about them. (On black, the spider moving through the light looks the same: kept.)
      if (good < 0.15 * n || (dark < 0.5 * N && Math.abs(frameStep(ev)) > MOVING)) prof = null;
      else {
        // how far the picture moved along the sensor's rows (frame centre), as a fraction of them
        const pp = apply(rel, 0, 0), dx = pp[0] * h, dy = pp[1] * h;
        shift = [dy, -dx, -dy, dx][this.q] / n;
      }
    }
    if (!ev) ev = prev ? this.refind(pat, gray) : new Float32Array(EV_N);
    ev.set(quantiles(gray, QUANT, 2), 2 * BINS);   // the picture's overall brightness: NQ points of its spread
    if (!ok || !C) this.key = null; else if (!this.key || this.k % 3 === 0) this.link(pat, C, ev);   // every third frame will do
    // keep this frame for the next one (a copy: the caller reuses its buffer)
    if (!this.prev) this.prev = new Float32Array(N);
    for (let i = 0; i < N; i++) this.prev[i] = gray[i];
    this.prevPat = pat; this.prevC = C ? C.slice() : null; this.prevOk = !!ok;
    return { prof, shift, glow, ev };
  }
  // The tracker lost it: line the frame up with the one before by its patches, from where it was or by searching for it.
  // Without that, all there is is how bright the two pictures are overall, and after a lens hop those show different things.
  refind(pat, gray) {
    const { w, h } = this, key = this.prevPat, tries = [() => [1, 0, 0, 1, 0, 0], () => (this.finds++ < FINDS ? findPatches(pat, key, w, h) : null)];
    for (const from of tries) {
      const A0 = from(), A = A0 && alignPatches(pat, key, w, h, A0); if (!A) continue;
      const d = this.exposureStep(pat, key, A); if (this.spread < KEY_FIT) return d;
    }
    return this.exposureStep(gray, this.prev, null);
  }
  // The same comparison with a reference frame from (often many) seconds ago, so small errors can't pile up over
  // thousands of frames. A reference is used for as long as it shows enough of the same place and its patches line up;
  // then an older one that shows this place takes over, or else the frame before. Fills ev from LINK on: how many frames
  // back the reference is (0 = none), the changes, the shares.
  link(pat, C, ev) {
    const { w, h } = this, k = this.k;
    const against = key => {
      const rel = compose(invert(key.C), C), z = Math.hypot(rel[0], rel[1]);
      if (z > KEY_ZOOM || z < 1 / KEY_ZOOM || overlap(rel, w / h) < KEY_VIEW) return false;
      const a = rel[0], b = rel[1], ox = -(w / 2 - 0.5) / h, oy = -(h / 2 - 0.5) / h;
      const A = alignPatches(pat, key.pat, w, h, [a, -b, b, a, (a * ox - b * oy + rel[2]) * h + w / 2 - 0.5, (b * ox + a * oy + rel[3]) * h + h / 2 - 0.5]);
      if (!A) return false;
      const d = this.exposureStep(pat, key.pat, A), good = this.spread < KEY_FIT;
      if (good) { ev[LINK] = k - key.k; for (let i = 0; i < 2 * BINS; i++) ev[LINK + 1 + i] = d[i]; }
      return good;
    };
    if (this.key && against(this.key)) return;
    const was = this.key; this.key = null;
    for (const key of this.keys) if (key !== was && against(key)) { this.key = key; return; }
    // a new one: the frame before, which was still tied to the old reference (or this frame, after losing track)
    const nk = this.prevOk && this.prevC ? { k: k - 1, C: this.prevC, pat: this.prevPat } : { k, C: C.slice(), pat };
    this.keys.push(nk); if (this.keys.length > KEYS) this.keys.splice(1, 1);   // the first one stays: clips often come back to where they began
    this.key = nk; if (nk.k < k) against(nk);
  }
  // Average light around each pixel (a square of about 1/22 of the height), as a brightness 0…255. Exposure is judged on
  // these patches, not on single pixels: coming into focus, or a leg's edge a pixel off, only moves light around
  // locally, so a patch's average barely notices (pixel by pixel, bark snapping into focus read as 1 stop darker).
  patches(gray) {
    const { w, h } = this, R = Math.max(2, Math.round(h / 45)), out = new Float32Array(w * h);
    const I = this.sat || (this.sat = new Float64Array((w + 1) * (h + 1)));   // running sums of light
    const lin = LIN || (LIN = Float64Array.from({ length: 256 }, (_, v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }));
    const enc = ENC || (ENC = Float32Array.from({ length: 4097 }, (_, i) => { const l = (i / 4096) ** 2; return 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055); }));
    for (let y = 0; y < h; y++) {
      let r = 0;
      for (let x = 0; x < w; x++) { r += lin[gray[y * w + x] | 0]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + r; }
    }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1), a = y0 * (w + 1), b = y1 * (w + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), m = (I[b + x1] - I[b + x0] - I[a + x1] + I[a + x0]) / ((x1 - x0) * (y1 - y0));
        const u = Math.sqrt(m > 0 ? m : 0) * 4096, q = u | 0; out[y * w + x] = q >= 4096 ? 255 : enc[q] + (u - q) * (enc[q + 1] - enc[q]);
      }
    }
    return out;
  }
  // Brightness change since another frame on the same bits of the scene, for each of BINS brightness ranges
  // (js/expo.js: Even out brightness): interquartile mean of log(now / before) per range, on patches(). Both frames are
  // read half the leftover sub-pixel shift away from their own pixel grid, in opposite directions, so both are softened
  // equally and the sum doesn't creep. A: [a, b, c, d, tx, ty], where a pixel (x, y) is in the other frame: (a·x + b·y + tx,
  // c·x + d·y + ty). Returns EV_N numbers: the changes, then the share of the picture behind each. A = null (tracker
  // lost): compares the two frames' brightness distributions instead, at a low weight.
  exposureStep(cur, prev, A) {
    const { w, h } = this, H = 96, R = 0.7, k = H / (2 * R), out = new Float32Array(EV_N), cnt = new Uint32Array(BINS);
    const range = this.evR || (this.evR = Uint8Array.from({ length: 256 }, (_, v) => { let q = 0; while (q < BINS && v >= EDGES[q + 1]) q++; return v < EDGES[0] || q >= BINS ? 255 : q; }));
    if (!A) {
      const T = Array.from({ length: 24 }, (_, i) => 0.04 * (i + 1)), A = quantiles(cur, T, 3), B = quantiles(prev, T, 3), sd = new Float64Array(BINS);
      A.forEach((v, i) => { const r = range[Math.min(255, Math.round((v + B[i]) / 2))]; if (r < 255) { sd[r] += Math.log((v + 1) / (B[i] + 1)); cnt[r]++; } });
      for (let r = 0; r < BINS; r++) if (cnt[r]) { out[r] = sd[r] / cnt[r]; out[BINS + r] = 0.004 * cnt[r]; }
      return out;
    }
    const sum = this.evS || (this.evS = new Float64Array(H * BINS)), num = this.evC || (this.evC = new Uint32Array(H * BINS)), S = Math.max(2, Math.round(h / 90)), M = Math.round(h / 45);
    sum.fill(0); num.fill(0);
    let tot = 0;
    const at = (g, X, Y) => { const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, j = yi * w + xi; return (g[j] * (1 - fx) + g[j + 1] * fx) * (1 - fy) + (g[j + w] * (1 - fx) + g[j + w + 1] * fx) * fy; };
    // patches that would hang over the edge of either frame hold different bits of the scene: left out
    for (let y = M + 1; y < h - M - 1; y += S) for (let x = M + 1; x < w - M - 1; x += S) {
      // the middle of the frame, in this frame and in the last: a macro lens darkens the edges, and while the camera
      // pans, things sliding into that shade look like the exposure dropping (0.1 stops a frame on a reversed lens)
      const X = A[0] * x + A[1] * y + A[4], Y = A[2] * x + A[3] * y + A[5], ux = 2 * x / w - 1, uy = 2 * y / h - 1, vx = 2 * X / w - 1, vy = 2 * Y / h - 1;
      if (ux * ux + uy * uy > RIM || vx * vx + vy * vy > RIM) continue;
      tot++;
      if (!(X >= M + 1 && Y >= M + 1 && X < w - M - 2 && Y < h - M - 2)) continue;
      const hx = (X - Math.floor(X)) / 2, hy = (Y - Math.floor(Y)) / 2, v = at(cur, x - hx, y - hy), p = at(prev, X - hx, Y - hy), r = range[(v + p) / 2 + 0.5 | 0];
      if (r === 255) continue;
      const d = Math.log((v + 1) / (p + 1)), q = r * H + Math.min(H - 1, Math.max(0, Math.floor((d + R) * k)));
      sum[q] += d; num[q]++; cnt[r]++;
    }
    let sp = 0, ns = 0;
    for (let r = 0; r < BINS; r++) {
      const n = cnt[r]; if (n < 12) continue;
      const q1 = n / 4, q3 = 3 * n / 4, o = r * H; let acc = 0, s = 0, lo1 = 0, hi1 = 0;
      for (let q = 0; q < H && acc < q3; q++) { const c = num[o + q]; if (!c) continue; if (acc <= q1) lo1 = q + (q1 - acc) / c; hi1 = q + Math.min(1, (q3 - acc) / c); const lo = Math.max(acc, q1), hi = Math.min(acc + c, q3); if (hi > lo) s += (hi - lo) * sum[o + q] / c; acc += c; }
      out[r] = s / (q3 - q1); out[BINS + r] = n / tot; sp += n * (hi1 - lo1) / k; ns += n;
    }
    this.spread = ns ? sp / ns : 9;   // how much the patches disagree (middle half, log): large when the two views don't line up
    return out;
  }
}

// Share of the middle of this frame that is also in the middle of the other one (rel: this → other, height units).
function overlap(rel, asp) {
  let c = 0, t = 0;
  for (let y = -0.45; y < 0.5; y += 0.1) for (let x = -0.45; x < 0.5; x += 0.05) {
    if (4 * (x * x + y * y) > RIM) continue;
    const p = apply(rel, x * asp, y); t++; if (4 * ((p[0] / asp) ** 2 + p[1] ** 2) < RIM) c++;
  }
  return c / t;
}
// Where is this view in the other one, when the tracker has lost it? (The phone hopping to another lens moves the picture
// by a third of its height in one frame.) Tries sizes ½–2× and shifts of up to 40% on coarse patch maps, every other
// one first, then around the best. Returns [a, b, c, d, tx, ty] to start alignPatches from, or null.
export function findPatches(cur, key, w, h) {
  const c = Math.max(4, Math.round(h / 45)), W = Math.floor(w / c), H = Math.floor(h / c), small = g => {   // log brightness on a coarse grid
    const o = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) o[y * W + x] = Math.log(g[(y * c + (c >> 1)) * w + x * c + (c >> 1)] + 8); return o;
  };
  const A = small(cur), B = small(key), dX = Math.round(0.2 * W) * 2, dY = Math.round(0.2 * H) * 2, seen = new Map();
  const grid = q => {   // this frame's coarse points → the other frame's, enlarged about the middle
    if (!seen.has(q)) { const z = 2 ** (q / 8), p = []; for (let y = 1; y < H - 1; y += 2) for (let x = 1; x < W - 1; x += 2) p.push(A[y * W + x], W / 2 + (x - W / 2) * z + 0.5, H / 2 + (y - H / 2) * z + 0.5); seen.set(q, Float32Array.from(p)); }
    return seen.get(q);
  };
  let best = 0, at = null;
  const look = (q, sx, sy) => {   // how alike the two are, whatever the exposure (correlation)
    const p = grid(q); let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0;
    for (let i = 0; i < p.length; i += 3) { const X = Math.floor(p[i + 1] + sx), Y = Math.floor(p[i + 2] + sy); if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const u = p[i], v = B[Y * W + X]; n++; a += u; b += v; aa += u * u; bb += v * v; ab += u * v; }
    if (n < 0.35 * p.length / 3) return;
    const r = (ab - a * b / n) / Math.sqrt((aa - a * a / n) * (bb - b * b / n) + 1e-9); if (r > best) { best = r; at = [q, sx, sy]; }
  };
  for (let q = -8; q <= 8; q += 2) for (let sy = -dY; sy <= dY; sy += 2) for (let sx = -dX; sx <= dX; sx += 2) look(q, sx, sy);
  if (!at) return null;
  const [q0, x0, y0] = at; for (let q = q0 - 1; q <= q0 + 1; q++) for (let sy = y0 - 2; sy <= y0 + 2; sy++) for (let sx = x0 - 2; sx <= x0 + 2; sx++) look(q, sx, sy);
  if (best < 0.6) return null;
  const z = 2 ** (at[0] / 8); return [z, 0, 0, z, w / 2 * (1 - z) + at[1] * c, h / 2 * (1 - z) + at[2] * c];
}
// Fine-tune how one patch map lies on another: cur's pixel (x, y) is at (a·x + b·y + tx, c·x + d·y + ty) in key.
// A: [a, b, c, d, tx, ty] to start from. Least squares on log brightness, with one overall exposure change, robust to
// things that moved. The tilt a similarity can't follow (walking round a trunk) is what matters over seconds.
// Returns the best A, or null when there's too little to go on.
export function alignPatches(cur, key, w, h, A0) {
  const A = finest(cur, key, w, h, A0);
  // the same place seen moments later is hardly stretched (2% at most on real clips); a wrong match needs a lot of it (16%)
  return A && Math.hypot(A[0] - A[3], A[1] + A[2]) < 0.1 * Math.hypot(A[0] + A[3], A[1] - A[2]) ? A : null;
}
function finest(cur, key, w, h, A0) {
  const S = Math.max(2, Math.round(h / 45)), M = S + 3, cx = w / 2, cy = h / 2, sc = 2 / h, A = A0.slice(), smp = [], J = new Float64Array(7);
  let best = A0, least = Infinity;
  const at = (g, X, Y) => { const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, j = yi * w + xi; return (g[j] * (1 - fx) + g[j + 1] * fx) * (1 - fy) + (g[j + w] * (1 - fx) + g[j + w + 1] * fx) * fy; };
  for (let it = 0, still = 0; it < 7 && still < 2; it++) {
    smp.length = 0; const d = [];
    for (let y = M; y < h - M; y += S) for (let x = M; x < w - M; x += S) {
      const u = 2 * x / w - 1, v = 2 * y / h - 1; if (u * u + v * v > 1) continue;
      const X = A[0] * x + A[1] * y + A[4], Y = A[2] * x + A[3] * y + A[5]; if (!(X >= M && Y >= M && X <= w - M - 1 && Y <= h - M - 1)) continue;
      const c = cur[y * w + x], k = at(key, X, Y); if (c < 12 || k < 12 || c > 225 || k > 225) continue;
      const r = Math.log((c + 1) / (k + 1)); smp.push(x, y, X, Y, r, k); d.push(r);
    }
    if (d.length < 80) return it ? best : null;
    d.sort((p, q) => p - q); const mid = d[d.length >> 1], off = d.map(v => Math.abs(v - mid)).sort((p, q) => p - q)[d.length >> 1] * 1.5 + 0.005;
    if (off < least) { least = off; best = A.slice(); }
    const H = Array.from({ length: 7 }, () => new Float64Array(8));
    for (let i = 0; i < smp.length; i += 6) {
      const X = smp[i + 2], Y = smp[i + 3], r = smp[i + 4] - mid, k = 4 * (smp[i + 5] + 1), px = (smp[i] - cx) * sc, py = (smp[i + 1] - cy) * sc, wt = 1 / (1 + (r / (2 * off)) ** 2);
      const gx = (at(key, X + 2, Y) - at(key, X - 2, Y)) / k, gy = (at(key, X, Y + 2) - at(key, X, Y - 2)) / k;
      J[0] = gx * px; J[1] = gx * py; J[2] = gy * px; J[3] = gy * py; J[4] = gx; J[5] = gy; J[6] = 1;
      for (let a = 0; a < 7; a++) { H[a][7] += wt * J[a] * r; for (let b = 0; b < 7; b++) H[a][b] += wt * J[a] * J[b]; }
    }
    const t = (H[4][4] + H[5][5]) / 2; for (let a = 0; a < 6; a++) H[a][a] += (a < 4 ? 0.01 : 0.001) * t;   // the tilt needs evidence
    for (let a = 0; a < 7; a++) {
      let p = a; for (let b = a + 1; b < 7; b++) if (Math.abs(H[b][a]) > Math.abs(H[p][a])) p = b;
      [H[a], H[p]] = [H[p], H[a]]; if (Math.abs(H[a][a]) < 1e-12) return best;
      for (let b = 0; b < 7; b++) if (b !== a) { const f = H[b][a] / H[a][a]; for (let c = a; c < 8; c++) H[b][c] -= f * H[a][c]; }
    }
    const D = H.map((q, a) => q[7] / q[a]), mv = Math.hypot(D[4], D[5]), f = mv > 12 ? 12 / mv : 1, big = Math.max(...D.slice(0, 4).map(Math.abs));
    for (let a = 0; a < 4; a++) A[a] += f * D[a] * sc;
    A[4] += f * (D[4] - (D[0] * cx + D[1] * cy) * sc); A[5] += f * (D[5] - (D[2] * cx + D[3] * cy) * sc);
    still = mv < 0.05 && big < 0.1 ? still + 1 : 0;
  }
  return best;
}

// ── small numerical helpers ──
function fft(re, im) {   // in place, length a power of two
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half, xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
const pow2 = x => { let p = 1; while (p < x) p <<= 1; return p; };
const median = a => { const s = Float64Array.from(a).sort(); return s.length ? s[s.length >> 1] : 0; };

// Centred cubic B-spline (support ±2).
function bsp(x) { x = Math.abs(x); return x < 1 ? (4 - 6 * x * x + 3 * x * x * x) / 6 : x < 2 ? (2 - x) ** 3 / 6 : 0; }
// Spline knots: centres at t0 + (j − 1)·dt, j = 0…J−1, so the four non-zero weights at any t in [t0, t1] add up to 1.
function knots(t0, t1, dt) { return { t0, dt, J: Math.ceil((t1 - t0) / dt) + 3 }; }
function weightsAt(K, t) {   // → [j0, w0, w1, w2, w3]: the four non-zero weights, for j0…j0+3
  const x = (t - K.t0) / K.dt + 1, j0 = Math.floor(x) - 1, out = [j0];
  for (let d = 0; d < 4; d++) { const j = j0 + d; out.push(j >= 0 && j < K.J ? bsp(x - j) : 0); }
  return out;
}

// Banded symmetric positive definite solve (Cholesky). A: Float64Array P×(bw+1), A[i*(bw+1)+d] = A_{i,i−d}.
function bandSolve(A, P, bw, y) {
  const W = bw + 1, L = new Float64Array(P * W);
  for (let i = 0; i < P; i++) {
    for (let j = Math.max(0, i - bw); j <= i; j++) {
      let s = A[i * W + (i - j)];
      for (let k = Math.max(0, i - bw, j - bw); k < j; k++) s -= L[i * W + (i - k)] * L[j * W + (j - k)];
      if (i === j) L[i * W] = Math.sqrt(Math.max(s, 1e-12));
      else L[i * W + (i - j)] = s / L[j * W];
    }
  }
  const z = new Float64Array(P);
  for (let i = 0; i < P; i++) { let s = y[i]; for (let k = Math.max(0, i - bw); k < i; k++) s -= L[i * W + (i - k)] * z[k]; z[i] = s / L[i * W]; }
  const x = new Float64Array(P);
  for (let i = P - 1; i >= 0; i--) { let s = z[i]; for (let k = i + 1; k <= Math.min(P - 1, i + bw); k++) s -= L[k * W + (k - i)] * x[k]; x[i] = s / L[i * W]; }
  return x;
}

// ── fitting ──
// frames: array (per frame index) of { prof: Int16Array | null, shift } (null where not measured)
// times: Float64Array (s) of every frame. q, n, nb: as the probe. Returns the stripe model, or
// { found: false, peak, ... } when there are none worth removing.
export function fitBands(frames, times, { n, nb, q = 0, M = 2, knotSec = 1, minPeak = 25, minDepth = 0.004, fixF = null, fixNu = null } = {}) {
  const K = times.length;
  const ok = new Uint8Array(K);
  let nOk = 0;
  for (let k = 1; k < K; k++) if (frames[k] && frames[k].prof && isFinite(frames[k].shift)) { ok[k] = 1; nOk++; }
  if (nOk < 40) return { found: false, why: 'too few measured frames', frames: nOk };
  const dts = []; for (let k = 1; k < K; k++) dts.push(times[k] - times[k - 1]);
  const fps = 1 / Math.max(1e-4, median(dts));
  const val = (k, r) => { const v = frames[k].prof[r]; return v === NONE ? NaN : v / SCALE; };

  // 1. find the stripes: strongest peak of the 2-D spectrum over a window of up to 2048 frames with the most data
  const WIN = Math.min(2048, K);
  let best0 = 0, bestN = -1;
  for (let s = 0; s + WIN <= K || s === 0; s += Math.max(1, WIN >> 2)) {
    let c = 0; for (let k = s; k < Math.min(K, s + WIN); k++) c += ok[k];
    if (c > bestN) { bestN = c; best0 = s; }
    if (s + WIN >= K) break;
  }
  const NR = pow2(n) * 4, nF = NR >> 1, KT = pow2(Math.min(WIN, K)), Kw = Math.min(WIN, K - best0);
  const SR = new Float32Array(nF * KT), SI = new Float32Array(nF * KT);
  const re = new Float64Array(NR), im = new Float64Array(NR);
  const hannR = Float64Array.from({ length: n }, (_, r) => 0.5 - 0.5 * Math.cos(2 * Math.PI * (r + 0.5) / n));
  for (let kk = 0; kk < Kw; kk++) {
    const k = best0 + kk; if (!ok[k]) continue;
    const ht = 0.5 - 0.5 * Math.cos(2 * Math.PI * (kk + 0.5) / Kw);
    let m = 0, c = 0; for (let r = 0; r < n; r++) { const v = val(k, r); if (v === v) { m += v; c++; } }
    m /= Math.max(1, c);
    re.fill(0); im.fill(0);
    for (let r = 0; r < n; r++) { const v = val(k, r); if (v === v) re[r] = (v - m) * hannR[r] * ht; }
    fft(re, im);
    for (let f = 0; f < nF; f++) { SR[f * KT + kk] = re[f]; SI[f * KT + kk] = im[f]; }
  }
  const P = new Float32Array(nF * KT), tr = new Float64Array(KT), ti = new Float64Array(KT);
  for (let f = 1; f < nF; f++) {
    for (let k = 0; k < KT; k++) { tr[k] = SR[f * KT + k]; ti[k] = SI[f * KT + k]; }
    fft(tr, ti);
    for (let k = 0; k < KT; k++) P[f * KT + k] = tr[k] * tr[k] + ti[k] * ti[k];
  }
  const fMin = Math.max(2, Math.ceil(0.75 * NR / n)), fMax = Math.min(nF - 3, Math.floor(nF * 0.8));
  const tMin = Math.max(2, Math.ceil(0.01 * KT));
  let pf = 0, pt = 0, pv = -1;
  for (let f = fMin; f <= fMax; f++) for (let k = 0; k < KT; k++) {
    const tk = k <= KT / 2 ? k : k - KT; if (Math.abs(tk) < tMin) continue;
    const v = P[f * KT + k]; if (v > pv) { pv = v; pf = f; pt = k; }
  }
  // background: median power around the peak (excluding the peak's own few bins)
  const bg = [];
  for (let f = Math.max(1, pf - 12); f <= Math.min(nF - 1, pf + 12); f++) for (let dk = -48; dk <= 48; dk++) {
    if (Math.abs(f - pf) <= 3 && Math.abs(dk) <= 3) continue;
    bg.push(P[f * KT + ((pt + dk) % KT + KT) % KT]);
  }
  // peak energy: the bins around the peak (a wave slightly off-grid spreads over its neighbours)
  let pe = 0; for (let f = pf - 2; f <= pf + 2; f++) for (let dk = -2; dk <= 2; dk++) pe += P[Math.max(0, Math.min(nF - 1, f)) * KT + ((pt + dk) % KT + KT) % KT];
  const peak = pe / 25 / Math.max(1e-30, median(bg));
  let F = pf * n / NR, nuF = (pt <= KT / 2 ? pt : pt - KT) / KT;   // stripes per picture height, cycles per frame
  if (!(peak >= minPeak)) return { found: false, why: 'no clear stripes', peak, F, nu: nuF * fps, frames: nOk };

  // 2. sharpen F and ν: windows of ~2 s, constant strength in each; maximise the variance explained
  const rows = []; for (let r = 0; r < n; r += 2) rows.push(r);
  const ur = Float64Array.from(rows, r => (r + 0.5) / n);
  const winLen = Math.max(20, Math.round(2 * fps));
  const usable = []; for (let k = 1; k < K; k++) if (ok[k]) usable.push(k);
  const pick = usable.length > 3000 ? usable.filter((_, i) => i % Math.ceil(usable.length / 3000) === 0) : usable;
  const TAU = 2 * Math.PI;
  // per-frame sums for a fit with per-frame offsets: Σx, Σr, Σxxᵀ, Σxr, then centred
  const explained = (Fv, nu) => {
    let tot = 0;
    const A = new Float64Array(16), y = new Float64Array(4), x = new Float64Array(4), s1 = new Float64Array(4), sxx = new Float64Array(16), sxr = new Float64Array(4);
    for (let w0 = 0; w0 < pick.length; w0 += winLen) {
      A.fill(0); y.fill(0);
      for (let ii = w0; ii < Math.min(pick.length, w0 + winLen); ii++) {
        const k = pick[ii], d = frames[k].shift, p1 = nu * times[k], p0 = nu * times[k - 1];
        s1.fill(0); sxx.fill(0); sxr.fill(0); let sr = 0, cnt = 0;
        for (let ri = 0; ri < rows.length; ri++) {
          const v = val(k, rows[ri]); if (v !== v) continue;
          const t1 = TAU * (Fv * ur[ri] + p1), t0 = TAU * (Fv * (ur[ri] + d) + p0);
          x[0] = Math.cos(t1) - Math.cos(t0); x[1] = Math.sin(t0) - Math.sin(t1);
          x[2] = Math.cos(2 * t1) - Math.cos(2 * t0); x[3] = Math.sin(2 * t0) - Math.sin(2 * t1);
          for (let c = 0; c < 4; c++) { s1[c] += x[c]; sxr[c] += x[c] * v; for (let e = 0; e <= c; e++) sxx[c * 4 + e] += x[c] * x[e]; }
          sr += v; cnt++;
        }
        if (cnt < 10) continue;
        for (let c = 0; c < 4; c++) { y[c] += sxr[c] - s1[c] * sr / cnt; for (let e = 0; e <= c; e++) A[c * 4 + e] += sxx[c * 4 + e] - s1[c] * s1[e] / cnt; }
      }
      for (let c = 0; c < 4; c++) for (let e = 0; e < c; e++) A[e * 4 + c] = A[c * 4 + e];
      const b = solveSmall(A, y, 4); if (b) tot += b[0] * y[0] + b[1] * y[1] + b[2] * y[2] + b[3] * y[3];
    }
    return tot;
  };
  let nu = nuF * fps;
  const golden = (f, lo, hi, it = 14) => {
    const g = (Math.sqrt(5) - 1) / 2;
    let a = lo, b = hi, c = b - g * (b - a), d = a + g * (b - a), fc = f(c), fd = f(d);
    for (let i = 0; i < it; i++) {
      if (fc > fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = f(c); }
      else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = f(d); }
    }
    return fc > fd ? c : d;
  };
  const dF = n / NR, dNu = fps / KT;
  if (fixF != null) { F = fixF; nu = fixNu; }
  else {
    F = golden(x => explained(x, nu), F - 1.5 * dF, F + 1.5 * dF);
    nu = golden(x => explained(F, x), nu - 1.5 * dNu, nu + 1.5 * dNu);
    F = golden(x => explained(x, nu), F - 0.4 * dF, F + 0.4 * dF, 10);
  }

  // 3. strength and phase over time: one least-squares fit, a cubic spline with a knot every knotSec seconds
  const Kn = knots(times[0], times[K - 1], knotSec), J = Kn.J, PU = 2 * M * J, bw = 2 * M * 6;
  const Wd = bw + 1, A = new Float64Array(PU * Wd), yv = new Float64Array(PU);
  const NC = 2 * M * 6, xs = new Float64Array(NC), s1 = new Float64Array(NC), sxr = new Float64Array(NC), sxx = new Float64Array(NC * NC);
  const cs1 = new Float64Array(M), sn1 = new Float64Array(M), cs0 = new Float64Array(M), sn0 = new Float64Array(M);
  // long clips: every other (third…) frame is plenty for a knot a second, and keeps the fit to a few seconds on a phone
  const fitFrames = usable.length > 6000 ? usable.filter((_, i) => i % Math.ceil(usable.length / 6000) === 0) : usable;
  for (const k of fitFrames) {
    const d = frames[k].shift, w1 = weightsAt(Kn, times[k]), w0 = weightsAt(Kn, times[k - 1]);
    if (Math.abs(w1[0] - w0[0]) > 1) continue;   // a gap in the clip: this pair spans too many knots
    const jlo = Math.max(0, Math.min(w1[0], w0[0])), jhi = Math.min(J - 1, Math.max(w1[0], w0[0]) + 3), nj = jhi - jlo + 1, nc = nj * 2 * M;
    const b1 = new Float64Array(nj), b0 = new Float64Array(nj);
    for (let j = jlo; j <= jhi; j++) {
      b1[j - jlo] = j >= w1[0] && j < w1[0] + 4 ? w1[1 + j - w1[0]] : 0;
      b0[j - jlo] = j >= w0[0] && j < w0[0] + 4 ? w0[1 + j - w0[0]] : 0;
    }
    s1.fill(0, 0, nc); sxr.fill(0, 0, nc); sxx.fill(0, 0, nc * nc); let sr = 0, cnt = 0;
    const p1 = nu * times[k], p0 = nu * times[k - 1];
    for (let ri = 0; ri < rows.length; ri++) {
      const v = val(k, rows[ri]); if (v !== v) continue;
      for (let m = 0; m < M; m++) {
        const t1 = TAU * (m + 1) * (F * ur[ri] + p1), t0 = TAU * (m + 1) * (F * (ur[ri] + d) + p0);
        cs1[m] = Math.cos(t1); sn1[m] = Math.sin(t1); cs0[m] = Math.cos(t0); sn0[m] = Math.sin(t0);
      }
      let ci = 0;
      for (let jj = 0; jj < nj; jj++) for (let m = 0; m < M; m++) {
        xs[ci++] = b1[jj] * cs1[m] - b0[jj] * cs0[m];
        xs[ci++] = b0[jj] * sn0[m] - b1[jj] * sn1[m];
      }
      for (let a = 0; a < nc; a++) { const xa = xs[a]; if (!xa) continue; s1[a] += xa; sxr[a] += xa * v; for (let b = 0; b <= a; b++) sxx[a * nc + b] += xa * xs[b]; }
      sr += v; cnt++;
    }
    if (cnt < 10) continue;
    const base = jlo * 2 * M;
    for (let a = 0; a < nc; a++) {
      yv[base + a] += sxr[a] - s1[a] * sr / cnt;
      for (let b = 0; b <= a; b++) A[(base + a) * Wd + (a - b)] += sxx[a * nc + b] - s1[a] * s1[b] / cnt;
    }
  }
  // smoothness: second differences of each coefficient over the knots, plus a tiny ridge
  const lam = 50 * (rows.length / 180);
  const idx = (j, m, c) => (j * M + m) * 2 + c;
  for (let m = 0; m < M; m++) for (let c = 0; c < 2; c++) for (let j = 0; j + 2 < J; j++) {
    const ids = [idx(j, m, c), idx(j + 1, m, c), idx(j + 2, m, c)], wts = [1, -2, 1];
    for (let a = 0; a < 3; a++) for (let b = 0; b <= a; b++) A[ids[a] * Wd + (ids[a] - ids[b])] += lam * wts[a] * wts[b];
  }
  for (let i = 0; i < PU; i++) A[i * Wd] += 1e-3;
  const coef = bandSolve(A, PU, bw, yv);

  const model = { v: BAND_V, found: true, F, nu, M, q: q & 3, t0: Kn.t0, dt: Kn.dt, J, coef: Float32Array.from(coef), peak, fps };
  // strength over the clip, and a cap against the spline's ends overshooting
  const amps = []; for (let m = 0; m < M; m++) amps.push([]);
  for (const k of usable) { const c = coefAt(model, times[k]); for (let m = 0; m < M; m++) amps[m].push(Math.hypot(c[2 * m], c[2 * m + 1])); }
  model.cap = Float32Array.from(amps.map(a => 2 * median(a)));
  model.depth = median(amps[0]);

  // 4. tone: how deep the stripes are in dark, middle and bright parts, relative to all of them together
  const gains = [1, 1, 1];
  for (let s = 0; s < 3; s++) {
    let num = 0, den = 0;
    for (const k of usable) {
      const d = frames[k].shift, c1 = coefAt(model, times[k]), c0 = coefAt(model, times[k - 1]);
      let sp = 0, sv = 0, spp = 0, spv = 0, c = 0;
      for (let i = 0; i < nb; i++) {
        const v = val(k, n + s * nb + i); if (v !== v) continue;
        const u = (i + 0.5) / nb, p = hWith(model, c1, u, times[k]) - hWith(model, c0, u + d, times[k - 1]);
        sp += p; sv += v; spp += p * p; spv += p * v; c++;
      }
      if (c < 4) continue;
      num += spv - sp * sv / c; den += spp - sp * sp / c;
    }
    if (den > 0) gains[s] = Math.max(0.3, Math.min(2, num / den));
  }
  const cen = [(LO + BIN_EDGES[0]) / 2 / 255, (BIN_EDGES[0] + BIN_EDGES[1]) / 2 / 255, (BIN_EDGES[1] + HI) / 2 / 255];
  model.gains = gains;
  model.tone = Float32Array.from({ length: TONE_N }, (_, i) => {
    const v = i / (TONE_N - 1);
    const g = v <= cen[0] ? gains[0] : v <= cen[1] ? gains[0] + (gains[1] - gains[0]) * (v - cen[0]) / (cen[1] - cen[0])
      : v <= cen[2] ? gains[1] + (gains[2] - gains[1]) * (v - cen[1]) / (cen[2] - cen[1]) : gains[2];
    const t = Math.max(0, Math.min(1, (v - 0.93) / 0.06));   // blown highlights: nothing to correct (it would add stripes)
    return g * (1 - t * t * (3 - 2 * t));
  });
  model.found = model.depth >= minDepth;
  if (!model.found) model.why = 'stripes too faint to matter';
  return model;
}

function solveSmall(A, y, n) {   // Gaussian elimination with partial pivoting (tiny systems)
  const a = Float64Array.from(A), b = Float64Array.from(y);
  for (let i = 0; i < n; i++) a[i * n + i] += 1e-12;
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r;
    if (Math.abs(a[p * n + c]) < 1e-18) return null;
    if (p !== c) { for (let k = 0; k < n; k++) { const t = a[c * n + k]; a[c * n + k] = a[p * n + k]; a[p * n + k] = t; } const t = b[c]; b[c] = b[p]; b[p] = t; }
    for (let r = c + 1; r < n; r++) { const f = a[r * n + c] / a[c * n + c]; for (let k = c; k < n; k++) a[r * n + k] -= f * a[c * n + k]; b[r] -= f * b[c]; }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < n; k++) s -= a[r * n + k] * x[k]; x[r] = s / a[r * n + r]; }
  return x;
}

// ── using a model ──
// [a1, b1, a2, b2, …] at time t (clamped to the clip, capped against overshoot at the ends)
export function coefAt(model, t) {
  const Kn = { t0: model.t0, dt: model.dt, J: model.J }, t1 = model.t0 + (model.J - 3) * model.dt;
  const w = weightsAt(Kn, Math.max(model.t0, Math.min(t1, t))), M = model.M, out = new Float64Array(2 * M);
  for (let d = 0; d < 4; d++) {
    const j = w[0] + d, wt = w[1 + d]; if (!wt || j < 0 || j >= model.J) continue;
    for (let m = 0; m < M; m++) { out[2 * m] += wt * model.coef[(j * M + m) * 2]; out[2 * m + 1] += wt * model.coef[(j * M + m) * 2 + 1]; }
  }
  if (model.cap) for (let m = 0; m < M; m++) {
    const a = Math.hypot(out[2 * m], out[2 * m + 1]), cap = model.cap[m];
    if (cap > 0 && a > cap) { out[2 * m] *= cap / a; out[2 * m + 1] *= cap / a; }
  }
  return out;
}
// log gain h at sensor row u (0…1) and time t (c: coefAt(model, t))
function hWith(model, c, u, t) {
  let h = 0;
  for (let m = 1; m <= model.M; m++) { const th = 2 * Math.PI * m * (model.F * u + model.nu * t); h += c[2 * m - 2] * Math.cos(th) - c[2 * m - 1] * Math.sin(th); }
  return h;
}
export const hAt = (model, u, t) => hWith(model, coefAt(model, t), u, t);
// What the GPU needs to correct the frame at time t, shown in a texture `texRot` quarter turns from the display
// (info.rot). Returns null when there's nothing to do.
export function bandUniforms(model, t, texRot = 0, strength = 1) {
  if (!model || !model.found || !(strength > 0)) return null;
  const c = coefAt(model, t), ph = model.nu * t;
  return { q: ((model.q - texRot) % 4 + 4) % 4, F: model.F, ph: ph - Math.floor(ph), c: Float32Array.from(c), M: model.M, tone: model.tone, k: strength };
}
// The correction for each frame of a clip: (time, frame info) → GPU settings, or null when there's nothing to do.
export function debander(model, strength = 1) {
  if (!model || !model.found || !(strength > 0)) return null;
  return (t, info) => {
    const u = bandUniforms(model, t, info ? info.rot : 0, strength);
    if (u && info) { u.w = info.texW; u.h = info.texH; }
    return u;
  };
}
// Whether the clip's background is mostly black (UV / night footage), from the analysis' darkness per frame.
export function darkBackground(glow) {
  if (!glow || !glow.dark || !glow.dark.length) return false;
  return median(Array.from(glow.dark).filter(v => v === v)) >= 0.5;
}
// For saving with the edit (plain arrays) and back.
export const bandToJSON = m => m && ({ ...m, coef: Array.from(m.coef || []), tone: m.tone ? Array.from(m.tone) : undefined, cap: m.cap ? Array.from(m.cap) : undefined });
export function bandFromJSON(o) {
  if (!o || o.v !== BAND_V) return null;
  return { ...o, coef: Float32Array.from(o.coef || []), tone: o.tone ? Float32Array.from(o.tone) : null, cap: o.cap ? Float32Array.from(o.cap) : null };
}
