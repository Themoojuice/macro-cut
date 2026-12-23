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
export const EV_N = 2 * BINS + NQ;   // per frame: BINS log changes, BINS shares of the picture (0…1), NQ brightnesses (0…255)
const MID = EDGES.slice(1).map((e, i) => Math.sqrt(e * EDGES[i]));
// how much each range follows the exposure, relative to the middle tones, before the clip says otherwise (measured on
// an S25 Ultra's own auto-exposure jump: 0.48 at mid grey, 0.33 at 165, 0.24 at 205, 0.04 at 225)
const PRIOR = [1.05, 1.1, 1.1, 1.08, 1.04, 1, 0.9, 0.72, 0.52, 0.28, 0.1];
const PULL = 0.008;
export const PER_STOP = 0.34;   // log coded brightness per stop of light in the middle tones (sRGB-like)

// One frame's exposure change on its own (log, middle tones), with the usual response: rough, but there straight away.
export function frameStep(ev) {
  let a = 0, c = 0; for (let b = 0; b < BINS; b++) { const w = ev[BINS + b]; a += w * PRIOR[b] * ev[b]; c += w * PRIOR[b] * PRIOR[b]; }
  return c > 0.02 ? a / c : 0;
}
// The fit. ev: EV_N per frame. Returns { E: exposure of each frame (log, middle tones; frame 0 = 0), s: response per
// range, seen: how much evidence each range had, F: Float32Array(256) brightness → exposure }.
export function fitExposure(ev, n = Math.floor(ev.length / EV_N), opts = {}) {
  const s = Float64Array.from(PRIOR), e = new Float64Array(n), seen = new Float64Array(BINS);
  // a range counts by its share of the picture, up to a quarter (a big flat background shouldn't drown everything else)
  const W = (k, b) => { const c = ev[k * EV_N + BINS + b]; return c >= 0.004 ? Math.min(0.25, c) : 0; };
  for (let it = 0; it < 12; it++) {
    for (let k = 1; k < n; k++) {
      let a = 0, c = 0;
      for (let b = 0; b < BINS; b++) { const w = W(k, b); if (!w) continue; const d = ev[k * EV_N + b]; a += w * s[b] * d; c += w * s[b] * s[b]; }
      let x = c > 0.003 ? a / c : 0;
      // once more, trusting ranges that disagree less (something moving through one range, a glint)
      if (c > 0.003) { a = 0; c = 0; for (let b = 0; b < BINS; b++) { const w0 = W(k, b); if (!w0) continue; const d = ev[k * EV_N + b], r = (d - x * s[b]) / 0.012, w = w0 / (1 + r * r); a += w * s[b] * d; c += w * s[b] * s[b]; } x = c > 1e-4 ? a / c : x; }
      e[k] = x;
    }
    for (let b = 0; b < BINS; b++) {
      let a = PULL * PRIOR[b], c = PULL;   // the prior weighs as much as a stop or so of change seen by a small range
      for (let k = 1; k < n; k++) { const w0 = W(k, b); if (!w0 || Math.abs(e[k]) < 0.006) continue; const d = ev[k * EV_N + b], r = (d - e[k] * s[b]) / 0.03, w = w0 / (1 + r * r); a += w * e[k] * d; c += w * e[k] * e[k]; }
      s[b] = Math.min(1.8, Math.max(0.04, a / c)); seen[b] = c - PULL;
    }
    const m = (s[4] + s[5]) / 2; for (let b = 0; b < BINS; b++) s[b] /= m;   // middle tones = 1
  }
  const F = responseCurve(s);
  return { E: anchored(ev, n, e, F, opts), s: Float32Array.from(s), seen: Float32Array.from(seen), F };
}
// Adding up hundreds of small changes has no memory: a tiny bias (coming into focus, panning through the lens's darker
// corners) grows without limit. So the sum is tied to the picture's overall brightness. That on its own is rough (it
// also changes when the camera moves to something paler) but can't run away. Least squares over all frames:
//   exposure steps match the measured changes (σ STEP per frame) and the exposure matches the overall level (σ LEVEL,
//   far-off frames count little), so within a second or so the changes rule, and over longer times the level does.
const STEP = 0.006, LEVEL = 0.12;
export function anchored(ev, n, e, F, { step = STEP, level = LEVEL } = {}) {
  const E = new Float64Array(n), G = new Float64Array(n), w = new Float64Array(n), at = v => { const i = Math.min(254, v | 0); return F[i] + (v - i) * (F[i + 1] - F[i]); };
  for (let k = 1; k < n; k++) E[k] = E[k - 1] + e[k];
  const Q = (k, j) => ev[k * EV_N + 2 * BINS + j], c = new Float64Array(NQ), tmp = [];
  const med = v => { if (!v.length) return NaN; v.sort((x, y) => x - y); return v[v.length >> 1]; };
  // overall level: how far each part of the brightness spread sits from its usual place (blown and black parts left out)
  const levels = () => {
    for (let j = 0; j < NQ; j++) { tmp.length = 0; for (let k = 0; k < n; k++) { const q = Q(k, j); if (q > 8 && q < 240) tmp.push(at(q) - G[k]); } c[j] = med(tmp); }
    for (let k = 0; k < n; k++) { tmp.length = 0; for (let j = 0; j < NQ; j++) { const q = Q(k, j); if (q > 8 && q < 240 && Number.isFinite(c[j])) tmp.push(at(q) - c[j]); } w[k] = tmp.length >= 2 ? tmp.length / NQ : 0; if (w[k]) G[k] = med(tmp); }
  };
  for (let k = 0; k < n; k++) { tmp.length = 0; for (let j = 0; j < NQ; j++) { const q = Q(k, j); if (q > 8 && q < 240) tmp.push(at(q)); } G[k] = tmp.length ? tmp.reduce((x, y) => x + y) / tmp.length : 0; }
  for (let it = 0; it < 6; it++) levels();
  if (level === 0) return Float32Array.from(G, v => v - G[0]);
  if (!Number.isFinite(level)) return Float32Array.from(E);
  // tridiagonal solve, re-weighted a few times
  const x = Float64Array.from(G), D = new Float64Array(n), R = new Float64Array(n), U = new Float64Array(n), ws = 1 / (step * step);
  for (let it = 0; it < 12; it++) {
    for (let k = 0; k < n; k++) {
      const r = (x[k] - G[k]) / level, wl = (it ? 1 / (1 + r * r) : 1) * w[k] / (level * level);
      D[k] = wl + 1e-6 + (k ? ws : 0) + (k < n - 1 ? ws : 0); U[k] = -ws; R[k] = wl * G[k] + (k ? ws * e[k] : 0) - (k < n - 1 ? ws * e[k + 1] : 0);
    }
    for (let k = 1; k < n; k++) { const m = U[k - 1] / D[k - 1]; D[k] -= m * U[k - 1]; R[k] -= m * R[k - 1]; }
    x[n - 1] = R[n - 1] / D[n - 1]; for (let k = n - 2; k >= 0; k--) x[k] = (R[k] - U[k] * x[k + 1]) / D[k];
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
