// Light (pure maths, no DOM, no GPU): Auto light (picks the Light sliders from the picture) and Even out brightness
// (undoes the phone's auto-exposure changing during a clip).

import { PRESETS, NEUTRAL, LIMITS, adjFor, applyAdj, wbMatrix } from './look.js';

// ───────────── the look's tone steps, as in js/gpu.js FS_FINAL (test/light.py checks they agree) ─────────────
export const toLin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const K = 0.7;
const roll = (x, g) => {   // exposure with the highlight shoulder
  const y = x * g; if (g <= 1 || y <= K) return y;
  const t = Math.min(1, Math.max(0, (y - K) / (g - K)));
  return K + (1 - K) * (1 - (1 - t) ** ((g - K) / (1 - K)));
};
// Tone of one pixel: r, g, b linear light (after white balance), P the settings. out[0] = OKLab lightness 0…1,
// out[1] = brightest channel of the finished pixel in linear light (≥ 1 = blown).
export function tone(r, g, b, P, gain, out) {
  r = roll(r, gain); g = roll(g, gain); b = roll(b, gain);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  let L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  L += P.shadows * 1.4 * L * Math.max(1 - L / 0.75, 0) ** 2;
  let t = Math.min(1, Math.max(0, (L - 0.5) / 0.5)); L -= P.highlights * 0.2 * t * t * (3 - 2 * t);
  const tb = Math.max(1 - L / 0.5, 0), tw = Math.max(1 - (1 - L) / 0.4, 0);
  L += P.blacks * 0.15 * tb * tb + P.whites * 0.15 * tw * tw;
  L = Math.max(0, 0.55 + (L - 0.55) * (1 + P.contrast));
  t = Math.min(1, Math.hypot(A, B) / 0.18);
  const k = (1 + P.saturation) * (1 + P.vibrance * (1 - t * t * (3 - 2 * t))), a = A * k, c = B * k;
  const l2 = (L + 0.3963377774 * a + 0.2158037573 * c) ** 3, m2 = (L - 0.1055613458 * a - 0.0638541728 * c) ** 3, s2 = (L - 0.0894841775 * a - 1.2914855480 * c) ** 3;
  out[0] = L;
  out[1] = Math.max(4.0767416621 * l2 - 3.3077115913 * m2 + 0.2309699292 * s2, -1.2684380046 * l2 + 2.6097574011 * m2 - 0.3413193965 * s2, -0.0041960863 * l2 - 0.7034186147 * m2 + 1.7076147010 * s2);
  return out;
}

// ───────────── Auto light ─────────────
// What a well-lit spider picture looks like here (OKLab lightness; 0.565 is mid grey): its shadows open, its middle
// near mid grey, bright parts bright but not blown, the frame's darkest bit dark and its lightest bit light. It starts
// from the preset's own values and only moves as far as the picture needs (a small cost for every step away), so a
// clip that's already well lit hardly changes and a preset keeps its character.
export const AUTO_KEYS = ['exposure', 'contrast', 'shadows', 'highlights', 'whites', 'blacks'];
// how far each may go from the preset, and the step that costs one unit (contrast can go further for haze, at a price)
const UNIT = { exposure: 1.2, contrast: 0.16, shadows: 0.375, highlights: 0.4, whites: 0.5, blacks: 0.425 };
const REACH = { exposure: [-1.2, 1.2], contrast: [-0.1, 0.45], shadows: [-0.1, 0.65], highlights: [-0.1, 0.7], whites: [-0.5, 0.5], blacks: [-0.5, 0.35] };

// frames: [{ rgb: Uint8Array (RGBA, as filmed), subj: Uint8Array | null (RGBA, red = in focus 0…255), w, h, gain }]
// look: a look (preset + tweaks). Returns { adj: { slider: −1…1 }, dark, values, before, after } or null if there's
// nothing to judge (black frames). Slider positions are relative to the look's preset.
export function autoLight(frames, look) {
  const base = PRESETS[look.preset] || NEUTRAL, abs = {};
  for (const k of ['temp', 'wbTint', 'saturation', 'vibrance']) abs[k] = applyAdj(k, base[k], (look.adj && look.adj[k]) || 0);
  const wb = wbMatrix(abs.temp, abs.wbTint), lut = Float32Array.from({ length: 256 }, (_, v) => toLin(v / 255));
  // is it a lit subject on black? then only the lit part is judged
  let nd = 0, n = 0;
  for (const f of frames) for (let i = 0; i < f.w * f.h * 4; i += 4) { n++; if (Math.max(f.rgb[i], f.rgb[i + 1], f.rgb[i + 2]) < 28) nd++; }
  if (!n) return null;
  const dark = nd / n > 0.5, floor = dark ? 45 : 0;
  // about 6000 pixels: linear light after white balance, how much each counts as subject, and as picture
  const step = Math.max(1, Math.round(Math.sqrt(n / 6000))), px = [];
  for (const f of frames) for (let y = step >> 1; y < f.h; y += step) for (let x = step >> 1; x < f.w; x += step) {
    const i = 4 * (y * f.w + x), R = f.rgb[i], G = f.rgb[i + 1], B = f.rgb[i + 2];
    if (Math.max(R, G, B) < floor) continue;
    const r = lut[R], g = lut[G], b = lut[B];
    // the subject: what's in focus, more so near the middle of the frame
    const dx = (x / f.w - 0.5) * 2, dy = (y / f.h - 0.5) * 2, mid = Math.exp(-1.6 * (dx * dx + dy * dy));
    const foc = f.subj ? f.subj[i] / 255 : 0.5;
    px.push(Math.max(0, wb[0] * r + wb[1] * g + wb[2] * b), Math.max(0, wb[3] * r + wb[4] * g + wb[5] * b), Math.max(0, wb[6] * r + wb[7] * g + wb[8] * b),
      dark ? 1 : 0.03 + foc * (0.15 + 0.85 * mid), f.gain || 1, Math.max(R, G, B) >= 250 ? 1 : 0);
  }
  const N = px.length / 6; if (N < 60) return null;
  const P = Float64Array.from(px), NB = 256, hs = new Float64Array(NB), hf = new Float64Array(NB), o = [0, 0];
  const pct = (h, tot, q) => { let a = 0; const w = q * tot; for (let i = 0; i < NB; i++) { if (a + h[i] >= w) return (i + (w - a) / (h[i] || 1)) / NB * 1.1; a += h[i]; } return 1.1; };
  const measure = S => {
    hs.fill(0); hf.fill(0); let ws = 0, blown = 0; const g0 = 2 ** S.exposure;
    for (let j = 0; j < 6 * N; j += 6) {
      tone(P[j], P[j + 1], P[j + 2], S, g0 * P[j + 4], o);
      const b = Math.min(NB - 1, Math.floor(o[0] / 1.1 * NB)); hs[b] += P[j + 3]; hf[b]++; ws += P[j + 3];
      if (o[1] >= 1.02 && !P[j + 5]) blown++;   // newly blown: not already white as filmed
    }
    return { s10: pct(hs, ws, 0.1), s50: pct(hs, ws, 0.5), s90: pct(hs, ws, 0.9), f1: pct(hf, N, 0.01), f50: pct(hf, N, 0.5), f75: pct(hf, N, 0.75), f995: pct(hf, N, 0.995), blown: blown / N };
  };
  const over = (v, a) => Math.max(0, v - a) ** 2, under = (v, a) => Math.max(0, a - v) ** 2;
  const start = {}; for (const k of [...AUTO_KEYS, 'saturation', 'vibrance']) start[k] = abs[k] != null ? abs[k] : base[k];
  const cost = S => {
    const m = measure(S);
    // too dark costs more than too bright: a pale leaf is meant to be pale. What's washed out gets a deeper black point
    // (f1) and more contrast, not less light, and the lightest bits stay light (f995).
    let c = 1.4 * under(m.s50, dark ? 0.58 : 0.52) + (dark ? 1.2 : 0.35) * over(m.s50, dark ? 0.64 : 0.66) + 2.2 * under(m.s10, dark ? 0.3 : 0.27) + 0.8 * over(m.s10, 0.36)
      + 1.5 * over(m.s90, 0.92) + 0.6 * under(m.s90, 0.78) + 1.5 * over(m.f995, 0.985) + 3 * under(m.f995, 0.94) + 12 * m.blown ** 2 + 0.25 * m.blown;
    if (!dark) c += 1.0 * over(m.f1, 0.18) + 1.2 * under(m.f1, 0.05) + 1.2 * over(m.f75, 0.87);
    for (const k of AUTO_KEYS) c += 0.004 * ((S[k] - start[k]) / UNIT[k]) ** 2;
    return c;
  };
  const S = { ...start }; let best = cost(S);
  const before = measure(S);
  const keys = dark ? AUTO_KEYS.filter(k => k !== 'blacks') : AUTO_KEYS;   // on black the black point is the preset's business
  for (let st = 0.25; st > 0.006; st /= 2) for (let round = 0; round < 6; round++) {
    let moved = false;
    for (const k of keys) {
      const [lo, hi] = REACH[k], d = st * (hi - lo);
      for (const sg of [1, -1]) {
        const v = Math.min(start[k] + hi, Math.max(start[k] + lo, S[k] + sg * d)), w = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v));
        if (Math.abs(w - S[k]) < 1e-9) continue;
        const T = { ...S, [k]: w }, c = cost(T);
        if (c < best - 1e-7) { best = c; S[k] = w; moved = true; break; }
      }
    }
    if (!moved) break;
  }
  const adj = {}, values = {};
  for (const k of keys) { const a = Math.round(adjFor(k, base[k], S[k]) * 100) / 100; adj[k] = Math.abs(a) < 0.015 ? 0 : a; values[k] = applyAdj(k, base[k], adj[k]); }
  return { adj, dark, values, before, after: measure({ ...S, ...values }) };
}

// ───────────── Even out brightness ─────────────
// The measurement (js/band.js BandProbe) gives, for every frame, how much brighter it is than the frame before on the
// same bits of the scene (lined up by the tracker): log of coded brightness, and the share of the picture that could
// be judged. Added up, that's the phone's exposure over the clip. The correction holds it at the kept parts' usual level.
const CODED_TO_STOPS = 2.15 / Math.LN2;   // coded (sRGB-like) log brightness → stops of light, for mid tones
export const EVEN_MAX = 1.3;              // at most this many stops either way

// → Float32Array: exposure of each frame in stops, relative to frame 0. Frames that couldn't be judged hold the level.
export function exposureTrack(ev, share, minShare = 0.04) {
  const E = new Float32Array(ev.length); let e = 0;
  for (let k = 1; k < ev.length; k++) { if (share[k] >= minShare && Number.isFinite(ev[k])) e += ev[k] * CODED_TO_STOPS; E[k] = e; }
  return E;
}
// How much the brightness changes in the kept parts: { range: stops between its 2nd and 98th percentile, jump: the
// biggest change within half a second, at: when }.
export function exposureSwing(E, times, kept = null) {
  const v = []; let jump = 0, at = 0;
  for (let k = 0, j = 0; k < E.length; k++) {
    if (kept && !kept[k]) continue;
    v.push(E[k]);
    while (times[k] - times[j] > 0.5) j++;
    if ((!kept || kept[j]) && Math.abs(E[k] - E[j]) > jump) { jump = Math.abs(E[k] - E[j]); at = times[k]; }
  }
  v.sort((a, b) => a - b);
  return v.length ? { range: v[Math.floor(0.98 * (v.length - 1))] - v[Math.floor(0.02 * (v.length - 1))], jump, at } : { range: 0, jump: 0, at: 0 };
}
// → Float32Array: stops to add to each frame. Lightly smoothed over time (σ 1.5 frames) so the measurement's own
// noise can't flicker, limited to ±EVEN_MAX with a soft knee.
export function evenGains(E, kept = null, strength = 1) {
  const n = E.length, v = []; for (let k = 0; k < n; k++) if (!kept || kept[k]) v.push(E[k]);
  v.sort((a, b) => a - b); const ref = v.length ? v[v.length >> 1] : 0, out = new Float32Array(n), w = [1, 0.8, 0.41, 0.135, 0.029];
  for (let k = 0; k < n; k++) {
    let s = 0, t = 0;
    for (let d = -4; d <= 4; d++) { const q = w[Math.abs(d)], j = Math.min(n - 1, Math.max(0, k + d)); s += q * E[j]; t += q; }
    out[k] = strength * EVEN_MAX * Math.tanh((ref - s / t) / EVEN_MAX);
  }
  return out;
}
