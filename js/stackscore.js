// MacroCut: how good is a stacked still? Six measures, 1000 points, a grade, and the facts behind each number.
// Pure functions (no DOM): js/app/stackgame.js feeds them the finished still, the plain centre frame (both rendered
// with the same look and framing) and what the stacker reported, and test/stackscore.test.mjs checks them.
//
// The still is measured at "HD size" (1080 pixels on its short side, or its own size if smaller, then scaled to HD),
// like the Look's detail sizes, so a 4K and a 1080p still are judged alike. Three detail bands per spot:
//   fine   picture − blur 1.2 px     hairs, facets: only there when that spot is truly in focus
//   mid    blur 1.2 − blur 4 px      edges and texture: still there when a little out of focus
//   coarse blur 4 − blur 12 px       shapes: still there when well out of focus (smooth background has none)
// "Detail" = mid or coarse clearly above the picture's own noise floor: the spider, the leaf, anything with form.
// "Sharp" = detail whose fine band is at least half as strong (relative to its mid band) as the sharpest parts of the
// still. That ratio doesn't care how contrasty a spot is, only how blurred.
export const SCORE_V = 1;

// ── blurs: three box passes ≈ Gaussian (Wells 1986), O(1) per pixel whatever the size ──
function boxes(sigma) {
  const n = 3, wIdeal = Math.sqrt(12 * sigma * sigma / n + 1);
  let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
  const wu = wl + 2, m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return [0, 1, 2].map(i => ((i < m ? wl : wu) - 1) / 2);
}
function boxH(src, dst, w, h, r) {
  const k = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const o = y * w; let acc = 0;
    for (let x = -r - 1; x < r; x++) acc += src[o + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      acc += src[o + Math.min(w - 1, x + r)] - src[o + Math.max(0, x - r - 1)];
      dst[o + x] = acc * k;
    }
  }
}
function boxV(src, dst, w, h, r) {
  const k = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r - 1; y < r; y++) acc += src[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      acc += src[Math.min(h - 1, y + r) * w + x] - src[Math.max(0, y - r - 1) * w + x];
      dst[y * w + x] = acc * k;
    }
  }
}
export function blur(src, w, h, sigma) {
  const a = new Float32Array(src), b = new Float32Array(src.length);
  if (sigma < 0.3) return a;
  for (const r of boxes(sigma)) { if (r < 1) continue; boxH(a, b, w, h, r); boxV(b, a, w, h, r); }
  return a;
}
// p-th quantile (0…1) of the values (optionally only where mask is set), from at most ~150k samples
function quantile(v, p, mask) {
  const n = v.length, step = Math.max(1, Math.floor(n / 150000)), s = [];
  for (let i = 0; i < n; i += step) if (!mask || mask[i]) s.push(v[i]);
  if (!s.length) return 0;
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
}

// Grain (σ of white noise, 0…1) as a function of brightness: phone grain is much stronger in the darks than in the
// brights once gamma-encoded. Immerkær's Laplacian-difference estimate in 16×16 blocks, grouped by block brightness
// (8 bins); in each bin the quiet end (10th percentile, corrected for the spread of 196-sample estimates) is grain,
// the rest is grain plus texture. Returns a function brightness → σ.
export function noiseProfile(Y, w, h) {
  const B = 16, NB = 8, per = Array.from({ length: NB }, () => []);
  for (let by = 1; by + B < h - 1; by += B) for (let bx = 1; bx + B < w - 1; bx += B) {
    let sum = 0, mu = 0;
    for (let y = by; y < by + B; y++) for (let x = bx; x < bx + B; x++) {
      const i = y * w + x; mu += Y[i];
      sum += Math.abs(Y[i - w - 1] - 2 * Y[i - w] + Y[i - w + 1] - 2 * Y[i - 1] + 4 * Y[i] - 2 * Y[i + 1] + Y[i + w - 1] - 2 * Y[i + w] + Y[i + w + 1]);
    }
    mu /= B * B;
    per[Math.min(NB - 1, Math.floor(mu * NB))].push(Math.sqrt(Math.PI / 2) / 6 * sum / (B * B));
  }
  const all = per.flat().sort((x, y) => x - y), glob = all.length ? all[Math.floor(all.length * 0.1)] / 0.935 : 0.002;
  let sig = per.map(a => { if (a.length < 6) return null; a.sort((x, y) => x - y); return a[Math.floor(a.length * 0.1)] / 0.935; });
  // bins without enough blocks: the nearest bin that has some (or the whole-picture figure)
  sig = sig.map((v, k) => { if (v != null) return v; for (let d = 1; d < NB; d++) for (const j of [k - d, k + d]) if (sig[j] != null) return sig[j]; return glob; });
  sig = sig.map(v => Math.max(v, 0.0011));   // 8-bit steps can't be smoother than this
  return mu => { const x = Math.min(NB - 1, Math.max(0, mu * NB - 0.5)), k = Math.min(NB - 2, Math.floor(x)), u = x - k; return sig[k] * (1 - u) + sig[k + 1] * u; };
}
export const noiseOf = (Y, w, h) => noiseProfile(Y, w, h)(0.5);
export const NOISE_GAIN = [0.912, 0.206, 0.0625];   // band RMS of white noise of σ 1: fine, mid, coarse (see the test)

// Luma (0…1, as displayed) and the brightest channel of an RGBA picture.
export function lumaOf(rgba, w, h) {
  const Y = new Float32Array(w * h), mx = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < w * h; i += 4, j++) {
    Y[j] = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    mx[j] = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
  }
  return { Y, mx };
}

// Blur of an edge, in pixels (Gaussian σ), from the fine/mid band ratio of the sharpest parts. Calibrated on 1/f
// textures (the statistics of natural detail) blurred by known amounts, with grain (test/stackscore.test.mjs):
// a phone frame at its sharpest is about 0.7–0.9 px at HD size; 2 px and beyond has no fine detail left (ratio 0).
const KAPPA_TO_BLUR = [[1.3, 0.4], [0.91, 0.7], [0.76, 0.86], [0.58, 1.03], [0.46, 1.22], [0.3, 1.5], [0.15, 1.8], [0, 2.2]];
export function blurFromKappa(k) {
  const T = KAPPA_TO_BLUR;
  if (k >= T[0][0]) return T[0][1];
  for (let i = 1; i < T.length; i++) if (k >= T[i][0]) { const [k0, b0] = T[i - 1], [k1, b1] = T[i]; return b0 + (b1 - b0) * (k0 - k) / (k0 - k1); }
  return T[T.length - 1][1];
}

/**
 * Measure a stacked still against its plain centre frame. ys / yc: luma at the same size (w×h), mx: brightest channel
 * of the still (for blown highlights). hd: HD pixels per pixel here (1080 / short side, ≥ 1 if the still is smaller).
 */
export function measureStill(ys, yc, mx, w, h, hd = 1) {
  const n = w * h, bands = Y => {
    const s1 = blur(Y, w, h, 1.2), s4 = blur(Y, w, h, 4), s12 = blur(Y, w, h, 12);
    const f = new Float32Array(n), m = new Float32Array(n), c = new Float32Array(n);
    for (let i = 0; i < n; i++) { const a = Y[i] - s1[i], b = s1[i] - s4[i], d = s4[i] - s12[i]; f[i] = a * a; m[i] = b * b; c[i] = d * d; }
    const rf = blur(f, w, h, 3), rm = blur(m, w, h, 5), rc = blur(c, w, h, 10);
    // (running sums leave tiny negatives where the energy is ~0)
    for (let i = 0; i < n; i++) { rf[i] = Math.sqrt(Math.max(rf[i], 0)); rm[i] = Math.sqrt(Math.max(rm[i], 0)); rc[i] = Math.sqrt(Math.max(rc[i], 0)); }
    return { rf, rm, rc, s4 };
  };
  const S = bands(ys), C = bands(yc);
  // grain at each spot (from its brightness), and what that grain alone puts in each band (white-noise band gains,
  // measured in the test)
  // Grain is read off the plain centre frame and used for both: a stack's grain varies from spot to spot (flat parts
  // average several frames and go quiet, detailed parts come from one frame and keep its grain), so its own quietest
  // blocks would understate the grain where the detail is.
  const prof = noiseProfile(yc, w, h), sgS = new Float32Array(n), sgC = new Float32Array(n);
  for (let i = 0; i < n; i++) { sgS[i] = prof(S.s4[i]); sgC[i] = prof(C.s4[i]); }
  const [gf, gm, gc] = NOISE_GAIN, pm = 0.06 * quantile(S.rm, 0.99), pc = 0.06 * quantile(S.rc, 0.99);
  const detail = new Uint8Array(n); let nd = 0;
  for (let i = 0; i < n; i++) if (S.rm[i] >= 3 * gm * sgS[i] + pm || S.rc[i] >= 3 * gc * sgS[i] + pc) { detail[i] = 1; nd++; }
  if (nd < n * 0.002) return { empty: true };
  // sharpness of a spot = its fine band over its mid band, grain taken out of both; only judged where there's clear
  // mid-band structure (a far out-of-focus spot has none, and counts as not sharp)
  const qOf = (B, sg, i) => {
    const nf = gf * sg[i], nm = gm * sg[i];
    const ms = Math.sqrt(Math.max(B.rm[i] * B.rm[i] - nm * nm, 0));
    if (ms < 2 * nm + 0.003) return -1;
    const fs = Math.sqrt(Math.max(B.rf[i] * B.rf[i] - nf * nf, 0));
    return fs < 1.5 * nf + 0.002 ? 0 : fs / (ms + 0.002);
  };
  const q = new Float32Array(n), qm = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (detail[i]) { q[i] = qOf(S, sgS, i); qm[i] = q[i] >= 0 ? 1 : 0; }
  const kappa = quantile(q, 0.9, qm), qmin = 0.5 * kappa;
  let sharpS = 0, sharpC = 0;
  for (let i = 0; i < n; i++) {
    if (!detail[i]) continue;
    if (q[i] >= qmin && q[i] > 0) sharpS++;
    const qc = qOf(C, sgC, i); if (qc >= qmin && qc > 0) sharpC++;
  }
  // stacking artefacts: where the centre frame was already sharp, the stack should be the same picture (other frames
  // only win where they're clearly sharper). Compared as light (linear, where defocus keeps the average: a sharp patch
  // of bright hairs on a dark body *looks* darker than the same patch blurred, but carries the same light), smoothed
  // 6 px, relative to how bright it is there. Ghost legs, smears and doubled edges change that; sharpening doesn't.
  const lin = Y => { const o = new Float32Array(n); for (let i = 0; i < n; i++) { const c = Y[i]; o[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; } return blur(o, w, h, 6); };
  const LS = lin(ys), LC = lin(yc);
  let dif = 0, nOK = 0;
  for (let i = 0; i < n; i++) {
    if (!detail[i]) continue;
    const qc = qOf(C, sgC, i);
    if (!(qc >= qmin && qc > 0)) continue;
    // what grain alone would make the two differ by here (two independent grains, smoothed 6 px; ×3 because phone and
    // compression grain is blotchier than white noise), taken off first
    const c = Math.max(C.s4[i], 0.04), slope = 2.4 / 1.055 * ((c + 0.055) / 1.055) ** 1.4, g = 3 * 1.13 * sgC[i] * slope / 21.3;
    dif += Math.max(Math.abs(LS[i] - LC[i]) - g, 0) / (LC[i] + 0.02); nOK++;
  }
  const mismatch = nOK > nd * 0.02 ? dif / nOK : 0;
  // exposure, on the detailed parts (that's where it matters): blown (a channel at the top), crushed (near black)
  let blown = 0, crushed = 0; const yd = [];
  for (let i = 0; i < n; i++) if (detail[i]) { if (mx[i] >= 250) blown++; if (ys[i] <= 0.025) crushed++; if ((i & 7) === 0) yd.push(ys[i]); }
  yd.sort((a, b) => a - b);
  return {
    coverage: sharpS / nd, boost: sharpS / Math.max(sharpC, nd * 0.01), sharpArea: sharpS / n, detailArea: nd / n,
    kappa, blurPx: blurFromKappa(kappa) * hd, mismatch,
    blown: blown / nd, crushed: crushed / nd, midY: yd[yd.length >> 1] || 0,
  };
}

// Hand shake across the stack: each frame's offset from the centre frame (HD px) against time; a smooth glide (a lean,
// a slow drift) is fine and is taken out with a straight-line-plus-curve fit; what's left is jitter.
export function shakeOf(moves) {
  if (!moves || moves.length < 3) return 0;
  const fit = k => {   // least squares v = a + b t + c t², residual RMS
    const t = moves.map(m => m[0]), v = moves.map(m => m[k]), N = t.length;
    const S = [0, 0, 0, 0, 0], R = [0, 0, 0];
    for (let i = 0; i < N; i++) { let p = 1; for (let e = 0; e < 5; e++) { S[e] += p; if (e < 3) R[e] += p * v[i]; p *= t[i]; } }
    const A = [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]];
    const det = M => M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
    const D = det(A); if (Math.abs(D) < 1e-12) return 0;
    const co = [0, 1, 2].map(j => det(A.map((r, i) => r.map((x, l) => l === j ? R[i] : x))) / D);
    let e = 0; for (let i = 0; i < N; i++) { const r = v[i] - co[0] - co[1] * t[i] - co[2] * t[i] * t[i]; e += r * r; }
    return e / N;
  };
  return Math.sqrt(fit(1) + fit(2));
}

// ── points ──
const lerp = (x, pts) => {   // piecewise-linear through [x, y] pairs (x ascending), clamped at the ends
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [a, b] = pts[i - 1], [c, d] = pts[i]; return b + (d - b) * (x - a) / (c - a); }
  return pts[pts.length - 1][1];
};
const CLEAN_CURVE = [[0.006, 1], [0.012, 0.8], [0.025, 0.3], [0.04, 0]];
export const MEASURES = [
  { id: 'focus', name: 'In focus', icon: '🎯', max: 300, about: 'How much of the spider (and anything else with detail) came out sharp.' },
  { id: 'crisp', name: 'Crispness', icon: '🔬', max: 200, about: 'How fine the sharpest detail is: hairs and eye facets, not just outlines.' },
  { id: 'boost', name: 'Stack boost', icon: '📚', max: 150, about: 'How much more is sharp than in the single best frame: did your lean sweep through the spider?' },
  { id: 'clean', name: 'Clean merge', icon: '👻', max: 125, about: 'No ghost legs, smears or doubled edges where the frames were joined.' },
  { id: 'steady', name: 'Steady hands', icon: '🤲', max: 100, about: 'How little the picture jittered between frames (a smooth lean or drift is fine).' },
  { id: 'light', name: 'Exposure', icon: '☀️', max: 125, about: 'Bright parts not blown out, dark parts not crushed, the spider not too dark or bright.' },
];
export const GRADES = [[900, 'S', 'Spood legend'], [800, 'A', 'Sharp shooter'], [650, 'B', 'Solid stack'], [500, 'C', 'Getting there'], [0, 'D', 'Back to the leaf']];
export const gradeOf = total => GRADES.find(([min]) => total >= min);

const pct = x => `${Math.round(x * 100)}%`;
// raw = measureStill(…) + { jitter, offered, lined, frames }
export function scoreStack(raw) {
  if (!raw || raw.empty) return null;
  const part = {
    focus: lerp(raw.coverage, [[0.1, 0], [0.3, 0.35], [0.55, 0.75], [0.8, 1]]),
    crisp: lerp(raw.blurPx, [[0.75, 1], [1.0, 0.85], [1.3, 0.65], [1.7, 0.35], [2.2, 0]]),
    boost: lerp(Math.log(Math.max(raw.boost, 1)), [[0, 0], [Math.log(1.25), 0.35], [Math.log(2), 0.75], [Math.log(3), 1]]),
    clean: lerp(raw.mismatch, CLEAN_CURVE),
    steady: lerp(raw.jitter, [[0.6, 1], [1.5, 0.85], [3, 0.6], [6, 0.25], [12, 0]]),
    light: Math.max(0, 1 - Math.max(0, raw.blown - 0.005) * 8 - Math.max(0, raw.crushed - 0.01) * 4 - Math.max(0, Math.abs(raw.midY - 0.45) - 0.2) * 2.5),
  };
  // nothing lined up but the centre frame: the "stack" is a single frame
  if (raw.lined != null && raw.lined <= 1) part.boost = 0;
  const facts = {
    focus: `${pct(raw.coverage)} of the detail is sharp`,
    crisp: `finest detail ≈ ${raw.blurPx < 0.55 ? 'pixel-sharp' : `${raw.blurPx.toFixed(1)} px soft`} (at HD size)`,
    boost: `×${raw.boost.toFixed(1)} the sharp area of one frame (${raw.lined ?? raw.frames} frames lined up)`,
    clean: raw.mismatch < 0.01 ? 'no ghosts or smears found' : raw.mismatch < 0.02 ? 'a little smearing where frames joined' : 'ghosts or smears where frames joined',
    steady: `${raw.jitter.toFixed(1)} px of jitter between frames`,
    light: [raw.blown > 0.005 && `${pct(raw.blown)} blown`, raw.crushed > 0.01 && `${pct(raw.crushed)} crushed`,
      Math.abs(raw.midY - 0.45) > 0.2 && (raw.midY < 0.45 ? 'spider on the dark side' : 'spider on the bright side')].filter(Boolean).join(', ') || 'well exposed',
  };
  const parts = MEASURES.map(m => ({ ...m, frac: part[m.id], pts: Math.round(part[m.id] * m.max), fact: facts[m.id] }));
  const total = parts.reduce((s, p) => s + p.pts, 0), [, grade, title] = gradeOf(total);
  return { v: SCORE_V, total, grade, title, parts };
}

// Where a score sits among earlier ones: rank 1 = best. Equal totals share the better rank.
export function rankOf(total, others) {
  const better = others.filter(t => t > total).length;
  return { rank: better + 1, of: others.length + 1, top: Math.max(1, Math.round(100 * (better + 1) / (others.length + 1))) };
}
