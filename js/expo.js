// Even out brightness (pure maths, no DOM, no GPU): undo exposure changes during a clip, whether the phone's own or
// someone riding the exposure up and down while filming.
//
// A camera changing its exposure doesn't change every brightness equally: middle tones move a lot, bright ones less
// (the phone rolls them off), white not at all. So the clip's own response is measured from the changes themselves:
// js/band.js exposureStep gives, for each frame and each of BINS brightness ranges, the log change since the frame
// before on the same bits of the scene. Every frame's changes are one number (how far the exposure moved) times one
// curve (how much each brightness follows): a rank-one fit gives both. Summing the curve's inverse gives F, brightness →
// exposure, and a frame is corrected by moving along it: out = F⁻¹(F(in) + shift). Blown white stays (nearly) white
// instead of turning grey, and lifted darks roll off at the top the way the phone would have done it.
//
// The table is applied to each frame as it goes onto the GPU (js/gpu.js FS_DEBAND), before anything else sees it.

export const EDGES = [10, 22, 38, 58, 82, 108, 134, 160, 185, 208, 228, 246], BINS = EDGES.length - 1;
export const NQ = 12, QUANT = Array.from({ length: NQ }, (_, i) => (i + 0.5) / NQ);   // the picture's brightness spread
// Per frame: BINS log changes since the frame before, BINS shares of the picture (0…1), NQ brightnesses (0…255); then
// from LINK on the same against a reference frame: how many frames back it is (0 = none), BINS changes, BINS shares.
export const LINK = 2 * BINS + NQ, EV_N = LINK + 1 + 2 * BINS;
const MID = EDGES.slice(1).map((e, i) => Math.sqrt(e * EDGES[i]));
// how much each range follows the exposure, relative to the middle tones, before the clip says otherwise (measured on
// an S25 Ultra's own auto-exposure jump: 0.48 at mid grey, 0.33 at 165, 0.24 at 205, 0.04 at 225)
export const PRIOR = [1.05, 1.1, 1.1, 1.08, 1.04, 1, 0.9, 0.72, 0.52, 0.28, 0.1];
const LONG = 20;   // a reference under LONG frames back drifts along with the steps: it doesn't count as one
const PULL = 0.008, FAR = 1.5;   // …and no range may answer more than half as much again, or less than two thirds, of what the phone's own jumps showed
export const PER_STOP = 0.34;   // log coded brightness per stop of light in the middle tones (sRGB-like)

// One frame's exposure change on its own (log, middle tones), with the usual response: rough, but there straight away.
export function frameStep(ev) {
  let a = 0, c = 0; for (let b = 0; b < BINS; b++) { const w = ev[BINS + b]; a += w * PRIOR[b] * ev[b]; c += w * PRIOR[b] * PRIOR[b]; }
  return c > 0.02 ? a / c : 0;
}
// The fit. ev: EV_N per frame. Returns { E: exposure of each frame (log, middle tones; frame 0 = 0), s: response per
// range, seen: how much evidence each range had, F: Float32Array(256) brightness → exposure, sure: share of frames with a far reference }.
export function fitExposure(ev, n = Math.floor(ev.length / EV_N), opts = {}) {
  const s = Float64Array.from(PRIOR), seen = new Float64Array(BINS);
  // the comparisons: row k = frame k with the one before, row n + k = with its reference
  const e = new Float64Array(2 * n), at = r => (r < n ? r * EV_N : (r - n) * EV_N + LINK + 1), has = r => (r < n ? r > 0 : ev[(r - n) * EV_N + LINK] > 0);
  // a range counts by its share of the picture, up to a quarter (a big flat background shouldn't drown everything else)
  const W = (o, b) => { const c = ev[o + BINS + b]; return c >= 0.004 ? Math.min(0.25, c) : 0; };
  const V = (o, b) => ev[o + BINS + b], vote = new Uint8Array(BINS);
  for (let it = 0; it < 12; it++) {
    for (let r = 1; r < 2 * n; r++) {
      e[r] = NaN; if (!has(r)) continue;
      const o = at(r), tol = r < n ? 0.012 : 0.03; let a = 0, c = 0, m = 0;
      for (let b = 0; b < BINS; b++) { const w = W(o, b); if (!w) continue; c += w * s[b] * s[b]; vote[m++] = b; }
      if (!(c > 0.003)) continue;
      // every range votes by how much of the picture it is, and the middle vote wins: a dark spider turning changes the
      // dark tones only, and the pale leaf that is most of the picture knows that the exposure hasn't moved
      const v = vote.subarray(0, m).sort((p, q) => ev[o + p] / s[p] - ev[o + q] / s[q]); let half = 0, k = 0; for (const b of v) half += V(o, b);
      for (let acc = 0; k < m; k++) { acc += V(o, v[k]); if (acc >= half / 2) break; }
      const x = ev[o + v[k]] / s[v[k]];
      // then as exact as the ranges that agree with it allow
      a = 0; c = 0;
      for (let b = 0; b < BINS; b++) { const w0 = W(o, b); if (!w0) continue; const d = ev[o + b], q = (d - x * s[b]) / tol, w = w0 / (1 + q * q); a += w * s[b] * d; c += w * s[b] * s[b]; }
      e[r] = c > 1e-4 ? a / c : x;
    }
    for (let b = 0; b < BINS; b++) {
      let a = PULL * PRIOR[b], c = PULL;   // the prior weighs as much as a stop or so of change seen by a small range
      for (let r = 1; r < 2 * n; r++) {
        if (!(Math.abs(e[r]) >= (r < n ? 0.006 : 0.05))) continue;
        const o = at(r), w0 = W(o, b); if (!w0) continue;
        const d = ev[o + b], q = (d - e[r] * s[b]) / 0.03, w = (r < n ? w0 : 0.1 * w0) / (1 + q * q); a += w * e[r] * d; c += w * e[r] * e[r];   // references: large changes, but the views line up less exactly
      }
      s[b] = Math.min(FAR * PRIOR[b], Math.max(PRIOR[b] / FAR, a / c)); seen[b] = c - PULL;
    }
    const m = (s[4] + s[5]) / 2; for (let b = 0; b < BINS; b++) s[b] /= m;   // middle tones = 1
  }
  const F = responseCurve(s);
  let sure = 0; for (let k = 0; k < n; k++) if (ev[k * EV_N + LINK] >= LONG) sure++;
  return { E: settle(ev, n, e, F, opts), s: Float32Array.from(s), seen: Float32Array.from(seen), F, sure: sure / Math.max(1, n) };
}
// From comparisons to one exposure per frame. Adding up thousands of small changes has no memory: a tiny bias (coming into
// focus, panning through the lens's darker corners) grows without limit. The references hold it: each frame is also
// compared with one from seconds ago. Where that breaks off (the tracker lost it) the picture's overall brightness
// takes over: rough, as it also changes when the camera moves to something paler, but it can't run away. Least squares:
//   E_k − E_(k−1) = the change (σ STEP; LOST when the frames couldn't be lined up),   E_k − E_reference = the change (σ REF),
//   E_k = the overall level (σ LEVEL; tighter, LEVEL_ALONE, in a clip that hardly has references)
// with outliers counting less.
const STEP = 0.006, LOST = 0.05, REF = 0.015, LEVEL = 0.3, LEVEL_ALONE = 0.12;
function settle(ev, n, e, F, { step = STEP, ref = REF, level = null } = {}) {
  const G = new Float64Array(n), wG = new Float64Array(n), at = v => { const i = Math.min(254, v | 0); return F[i] + (v - i) * (F[i + 1] - F[i]); };
  const Q = (k, j) => ev[k * EV_N + 2 * BINS + j], c = new Float64Array(NQ), tmp = [];
  const med = v => { if (!v.length) return NaN; v.sort((x, y) => x - y); return v[v.length >> 1]; };
  // overall level: how far each part of the brightness spread sits from its usual place (blown and black parts left out)
  for (let k = 0; k < n; k++) { tmp.length = 0; for (let j = 0; j < NQ; j++) { const q = Q(k, j); if (q > 8 && q < 240) tmp.push(at(q)); } G[k] = tmp.length ? tmp.reduce((x, y) => x + y) / tmp.length : 0; }
  for (let it = 0; it < 6; it++) {
    for (let j = 0; j < NQ; j++) { tmp.length = 0; for (let k = 0; k < n; k++) { const q = Q(k, j); if (q > 8 && q < 240) tmp.push(at(q) - G[k]); } c[j] = med(tmp); }
    for (let k = 0; k < n; k++) { tmp.length = 0; for (let j = 0; j < NQ; j++) { const q = Q(k, j); if (q > 8 && q < 240 && Number.isFinite(c[j])) tmp.push(at(q) - c[j]); } wG[k] = tmp.length >= 2 ? tmp.length / NQ : 0; if (wG[k]) G[k] = med(tmp); }
  }
  // the comparisons as links: from, to, change, σ, how far off is an outlier
  const A = [], B = [], D = [], S = [], O = []; let refs = 0;
  for (let k = 1; k < n; k++) {
    const o = k * EV_N; let share = 0; for (let b = 0; b < BINS; b++) share += ev[o + BINS + b];
    const known = Number.isFinite(e[k]), lost = share < 0.12; A.push(k - 1); B.push(k); D.push(known ? e[k] : 0); S.push(known && !lost ? step : LOST); O.push(known && !lost ? 0.03 : 0.2);
    if (Number.isFinite(e[n + k])) { if (ev[o + LINK] >= LONG) refs++; A.push(k - ev[o + LINK]); B.push(k); D.push(e[n + k]); S.push(ref); O.push(0.06); }
  }
  const lv = level ?? (refs > 0.1 * n ? LEVEL : LEVEL_ALONE), x = Float64Array.from(G), m = A.length, w = new Float64Array(m), wl = new Float64Array(n);
  const y = new Float64Array(n), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n), Td = new Float64Array(n), Tu = new Float64Array(n);
  for (let it = 0; it < 12; it++) {
    for (let i = 0; i < m; i++) { const r = it ? (D[i] - x[B[i]] + x[A[i]]) / O[i] : 0; w[i] = 1 / (S[i] * S[i] * (1 + r * r)); }
    for (let k = 0; k < n; k++) { const r = it ? (x[k] - G[k]) / lv : 0; wl[k] = wG[k] / (lv * lv * (1 + r * r)) + 1e-6; }
    // conjugate gradients on (Σ links + level) x = …, helped by the solution without the references (a chain: solved directly)
    Td.set(wl); Tu.fill(0); for (let k = 0; k < n; k++) y[k] = wl[k] * (G[k] - x[k]);
    for (let i = 0; i < m; i++) { const a = A[i], b = B[i], r = w[i] * (D[i] - x[b] + x[a]); y[b] += r; y[a] -= r; Td[a] += w[i]; Td[b] += w[i]; if (b - a === 1) Tu[a] -= w[i]; }
    for (let k = 1; k < n; k++) Td[k] -= Tu[k - 1] * Tu[k - 1] / Td[k - 1];
    const chain = () => { z.set(y); for (let k = 1; k < n; k++) z[k] -= Tu[k - 1] / Td[k - 1] * z[k - 1]; z[n - 1] /= Td[n - 1]; for (let k = n - 2; k >= 0; k--) z[k] = (z[k] - Tu[k] * z[k + 1]) / Td[k]; };
    chain(); p.set(z); let rz = 0; for (let k = 0; k < n; k++) rz += y[k] * z[k]; const stop = 1e-10 * rz;
    for (let cg = 0; cg < 300 && rz > stop && rz > 1e-14; cg++) {
      for (let k = 0; k < n; k++) q[k] = wl[k] * p[k];
      for (let i = 0; i < m; i++) { const d = w[i] * (p[B[i]] - p[A[i]]); q[B[i]] += d; q[A[i]] -= d; }
      let pq = 0; for (let k = 0; k < n; k++) pq += p[k] * q[k]; const al = rz / pq;
      for (let k = 0; k < n; k++) { x[k] += al * p[k]; y[k] -= al * q[k]; }
      chain(); let r2 = 0; for (let k = 0; k < n; k++) r2 += y[k] * z[k]; const be = r2 / rz; rz = r2; for (let k = 0; k < n; k++) p[k] = z[k] + be * p[k];
    }
  }
  return Float32Array.from(x, v => v - x[0]);
}
// brightness (0…255) → exposure, log units of the middle tones: the sum of dlog(v + 1) / response. White gets a wide
// last step, so a blown patch only comes down a little however far the exposure moves.
export function responseCurve(s) {
  const F = new Float32Array(256), at = v => {
    if (v <= MID[0]) return s[0]; if (v >= MID[BINS - 1]) return Math.max(0.05, s[BINS - 1] * (255 - v + 2) / (255 - MID[BINS - 1] + 2));
    let b = 0; while (v > MID[b + 1]) b++; const u = Math.log(v / MID[b]) / Math.log(MID[b + 1] / MID[b]); return s[b] + u * (s[b + 1] - s[b]);
  };
  for (let v = 1; v < 256; v++) F[v] = F[v - 1] + Math.log((v + 1) / v) / Math.max(0.05, at(v - 0.5));
  return F;
}
// The clip's HDR signal as the browser hands it over unconverted (mode 1 = HLG, 2 = PQ, as frameInfo().hdr) → ordinary
// brightness, for greys: js/gpu.js hdrFix.
const hdrGrey = (v, mode) => {
  const E = v / 255; let l;
  if (mode === 1) { l = E <= 0.5 ? E * E / 3 : (Math.exp((E - 0.55991073) / 0.17883277) + 0.28466892) / 12; l = 1000 * l ** 1.2 / 203; }
  else { const p = E ** (1 / 78.84375); l = 10000 * (Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p)) ** (1 / 0.1593017578125) / 203; }
  const P = 1000 / 203, j = 0.3, a = -j * j * (P - 1) / (j * j - 2 * j + P), b = (j * j - 2 * j * P + P) / (P - 1);
  if (l > j) l = (b * b + 2 * b * j + j * j) / (b - a) * (l + a) / (l + b);
  l = Math.min(1, l); return 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055);
};
// F measured on the unconverted signal, restated for ordinary brightness (frames are converted before they're levelled).
export function fromHdr(F, mode) {
  if (!mode) return F;
  const G = Float64Array.from({ length: 256 }, (_, v) => hdrGrey(v, mode)), out = new Float32Array(256);
  for (let v = 0, j = 0; v < 256; v++) { while (j < 254 && G[j + 1] < v) j++; const u = Math.min(1, Math.max(0, (v - G[j]) / Math.max(1e-6, G[j + 1] - G[j]))); out[v] = F[j] + u * (F[j + 1] - F[j]); }
  return out;
}
// How much the exposure moves within the frames that count (mask: 1 = counts): { range: stops between its 2nd and 98th
// percentile, jump: the biggest change within half a second, at: when that is }.
export function exposureSwing(E, times, mask = null) {
  const v = []; let jump = 0, at = 0;
  for (let k = 0, j = 0; k < E.length; k++) {
    if (mask && !mask[k]) continue;
    v.push(E[k]);
    while (times[k] - times[j] > 0.5) j++;
    if ((!mask || mask[j]) && Math.abs(E[k] - E[j]) > jump) { jump = Math.abs(E[k] - E[j]); at = times[k]; }
  }
  v.sort((a, b) => a - b); const n = v.length - 1;
  return n >= 0 ? { range: (v[Math.floor(0.98 * n)] - v[Math.floor(0.02 * n)]) / PER_STOP, jump: jump / PER_STOP, at } : { range: 0, jump: 0, at: 0 };
}
// The usual exposure of the frames that count.
export function usualLevel(E, mask = null) {
  const v = []; for (let k = 0; k < E.length; k++) if (!mask || mask[k]) v.push(E[k]);
  v.sort((a, b) => a - b); return v.length ? v[v.length >> 1] : 0;
}
// Seconds (of the frames that count) in which over a fifth of the picture was filmed pure white: nothing to bring back.
export function blownSecs(ev, times, mask = null) {
  let s = 0; const n = times.length, j = 2 * BINS + 9;
  for (let k = 0; k < n; k++) if ((!mask || mask[k]) && ev[k * EV_N + j] > 246) s += k < n - 1 ? times[k + 1] - times[k] : n > 1 ? times[k] - times[k - 1] : 0;
  return s;
}
// The 256-entry table for one frame: shift in log units (+ brighter). Values 0…255, not rounded.
export function shiftTable(F, shift, out = new Float32Array(256)) {
  let j = 0;
  for (let v = 0; v < 256; v++) {
    const t = F[v] + shift;
    if (t <= F[0]) { out[v] = 0; continue; } if (t >= F[255]) { out[v] = 255; continue; }
    if (F[j] > t) j = 0; while (j < 254 && F[j + 1] < t) j++;
    out[v] = j + (t - F[j]) / (F[j + 1] - F[j]);
  }
  return out;
}
