// Light (pure maths, no DOM, no GPU): Auto light, which picks the Light sliders from the picture. (Even out brightness
// is js/expo.js.)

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
// The spider's own light, by brightness (js/gpu.js FS_FINAL does the same). What's clearly brighter than its brightest
// quarter (top, linear light) isn't spider, whatever the mask says, and gets less: else a dark spider on a pale leaf wears a
// halo, and a mask a hair behind a moving one lights up the wood beside it.
// lg: log2(brightness / top). It fades over 2 × lift stops: any faster, and brighter things would come out darker than less
// bright ones (rings on pale leg bands).
export const lampOn = (lg, lift) => { const t = Math.min(1, Math.max(0, lg / Math.max(0.6, 2 * lift))); return lift > 0 ? 1 - t * t * (3 - 2 * t) : 1; };
export const AUTO_KEYS = ['exposure', 'contrast', 'shadows', 'highlights', 'whites', 'blacks'];
// how far each may go from the preset, and the step that costs one unit (contrast can go further for haze, at a price)
const UNIT = { exposure: 1.2, contrast: 0.16, shadows: 0.375, highlights: 0.4, whites: 0.5, blacks: 0.425 };
// (lift and dim: stops on the spider, and on everything else)
const LIFT = [-0.2, 1.4], DIM = [-0.6, 0];
const REACH = { exposure: [-1.2, 1.2], contrast: [-0.1, 0.45], shadows: [-0.1, 0.65], highlights: [-0.1, 0.7], whites: [-0.5, 0.5], blacks: [-0.5, 0.35], lift: LIFT, dim: DIM };

// frames: [{ rgb: Uint8Array (RGBA, before the look), subj: Uint8Array | null (RGBA, red = in focus 0…255), w, h,
//   spot: Uint8Array (0…255 per pixel, how much it's the spider: js/subject.js) or null when there's no spider in it }]
// With spots the spider alone is what's lit well (not whatever is in focus), frames without it only have to stay
// presentable, and there's a second light to place: lift on the spider itself, dim on everything else (stops, js/gpu.js
// u_spot). A dark spider on a pale leaf can't be lit with one exposure for both.
// look: a look (preset + tweaks). Returns { adj: { slider: −1…1 }, dark, values, before, after } or null if there's
// nothing to judge (black frames); with spots also lift and dim. Slider positions are relative to the look's preset.
export function autoLight(frames, look) {
  const spots = frames.filter(f => f.spot), lit = spots.length > 0;
  const base = PRESETS[look.preset] || NEUTRAL, abs = {};
  for (const k of ['temp', 'wbTint', 'saturation', 'vibrance']) abs[k] = applyAdj(k, base[k], (look.adj && look.adj[k]) || 0);
  const wb = wbMatrix(abs.temp, abs.wbTint), lut = Float32Array.from({ length: 256 }, (_, v) => toLin(v / 255));
  // is it a lit subject on black? then only the lit part is judged
  let nd = 0, n = 0;
  for (const f of frames) for (let i = 0; i < f.w * f.h * 4; i += 4) { n++; if (Math.max(f.rgb[i], f.rgb[i + 1], f.rgb[i + 2]) < 28) nd++; }
  if (!n) return null;
  const dark = nd / n > 0.5, floor = dark ? (lit ? 12 : 45) : 0;
  // about 6000 pixels: linear light after white balance, how much each counts as subject, and as picture
  const step = Math.max(1, Math.round(Math.sqrt(n / 6000))), px = [];
  for (const f of frames) for (let y = step >> 1; y < f.h; y += step) for (let x = step >> 1; x < f.w; x += step) {
    const i = 4 * (y * f.w + x), R = f.rgb[i], G = f.rgb[i + 1], B = f.rgb[i + 2];
    if (Math.max(R, G, B) < floor) continue;
    const r = lut[R], g = lut[G], b = lut[B];
    // the subject: what's in focus, more so near the middle of the frame
    const dx = (x / f.w - 0.5) * 2, dy = (y / f.h - 0.5) * 2, mid = Math.exp(-1.6 * (dx * dx + dy * dy));
    const foc = f.subj ? f.subj[i] / 255 : 0.5;
    const sp = lit ? (f.spot ? f.spot[y * f.w + x] / 255 : 0) : 0;
    px.push(Math.max(0, wb[0] * r + wb[1] * g + wb[2] * b), Math.max(0, wb[3] * r + wb[4] * g + wb[5] * b), Math.max(0, wb[6] * r + wb[7] * g + wb[8] * b),
      lit ? sp : dark ? 1 : 0.03 + foc * (0.15 + 0.85 * mid), Math.max(R, G, B) >= 250 ? 1 : 0, sp, 1);
  }
  // a small spider is only a few of those pixels: look at it more closely (last number 0: counts as spider, not as picture)
  if (lit) {
    let area = 0; for (const f of spots) for (let i = 0; i < f.spot.length; i += 7) area += f.spot[i] / 255 * 7;
    const near = Math.max(1, Math.round(Math.sqrt(area / 1500)));
    if (near < step) for (const f of spots) for (let y = 0; y < f.h; y += near) for (let x = 0; x < f.w; x += near) {
      const sp = f.spot[y * f.w + x] / 255, i = 4 * (y * f.w + x), R = f.rgb[i], G = f.rgb[i + 1], B = f.rgb[i + 2]; if (sp < 0.2 || Math.max(R, G, B) < floor) continue;
      const r = lut[R], g = lut[G], b = lut[B]; px.push(Math.max(0, wb[0] * r + wb[1] * g + wb[2] * b), Math.max(0, wb[3] * r + wb[4] * g + wb[5] * b), Math.max(0, wb[6] * r + wb[7] * g + wb[8] * b), sp, Math.max(R, G, B) >= 250 ? 1 : 0, sp, 0);
    }
  }
  const Q = 7, n1 = px.length / Q; if (n1 < 60) return null;
  const P = Float64Array.from(px); let N = 0; for (let j = 6; j < P.length; j += Q) N += P[j];
  const NB = 256, hs = new Float64Array(NB), hf = new Float64Array(NB), hb = new Float64Array(NB), o = [0, 0];
  const pct = (h, tot, q) => { let a = 0; const w = q * tot; for (let i = 0; i < NB; i++) { if (a + h[i] >= w) return (i + (w - a) / (h[i] || 1)) / NB * 1.1; a += h[i]; } return 1.1; };
  let top = 1; const lum = j => 0.2126 * P[j] + 0.7152 * P[j + 1] + 0.0722 * P[j + 2], lg = new Float64Array(n1);
  if (lit) {   // where the spider's brightest quarter starts
    const h = new Float64Array(400); let s = 0; for (let j = 0; j < P.length; j += Q) if (P[j + 5] > 0.5) { h[Math.min(399, 200 * Math.sqrt(lum(j)) | 0)] += P[j + 5]; s += P[j + 5]; }
    if (s > 0) { let a = 0, b = 0; while (b < 399 && (a += h[b]) < 0.75 * s) b++; top = Math.max(0.02, ((b + 1) / 200) ** 2); }
    for (let j = 0; j < n1; j++) lg[j] = Math.log2(Math.max(1e-5, lum(j * Q)) / top);
  }
  const measure = S => {
    hs.fill(0); hf.fill(0); hb.fill(0); let ws = 0, wb = 0, blown = 0, burnt = 0; const g0 = 2 ** S.exposure;
    for (let j = 0; j < Q * n1; j += Q) {
      tone(P[j], P[j + 1], P[j + 2], S, lit ? 2 ** (S.exposure + S.dim + (S.lift - S.dim) * P[j + 5] * lampOn(lg[j / Q], S.lift)) : g0, o);
      const b = Math.min(NB - 1, Math.floor(o[0] / 1.1 * NB)); const a = P[j + 6]; hs[b] += P[j + 3]; hf[b] += a; ws += P[j + 3]; hb[b] += a * (1 - P[j + 5]); wb += a * (1 - P[j + 5]);
      if (o[1] >= 1.02 && !P[j + 4]) { blown += a; burnt += P[j + 5]; }   // newly blown: not already white as filmed
    }
    return { s10: pct(hs, ws, 0.1), s50: pct(hs, ws, 0.5), s90: pct(hs, ws, 0.9), f1: pct(hf, N, 0.01), f50: pct(hf, N, 0.5), f75: pct(hf, N, 0.75), f995: pct(hf, N, 0.995), blown: blown / N, burnt: ws ? burnt / ws : 0, b50: pct(hb, wb, 0.5) };
  };
  const over = (v, a) => Math.max(0, v - a) ** 2, under = (v, a) => Math.max(0, a - v) ** 2;
  const start = {}; for (const k of [...AUTO_KEYS, 'saturation', 'vibrance']) start[k] = abs[k] != null ? abs[k] : base[k]; start.lift = start.dim = 0;
  const cost = S => {
    const m = measure(S);
    // too dark costs more than too bright: a pale leaf is meant to be pale. What's washed out gets a deeper black point
    // (f1) and more contrast, not less light, and the lightest bits stay light (f995).
    let c = 1.4 * under(m.s50, dark ? 0.58 : 0.52) + (dark ? 1.2 : 0.35) * over(m.s50, dark ? 0.64 : 0.66) + 2.2 * under(m.s10, dark ? 0.3 : 0.27) + 0.8 * over(m.s10, 0.36)
      + 1.5 * over(m.s90, 0.92) + 0.6 * under(m.s90, 0.78) + 1.5 * over(m.f995, 0.985) + 3 * under(m.f995, 0.94) + 12 * m.blown ** 2 + 0.25 * m.blown;
    if (!dark) c += 1.0 * over(m.f1, 0.18) + 1.2 * under(m.f1, 0.05) + 1.2 * over(m.f75, 0.87);
    if (lit) {
      // the spider a touch brighter than what's round it, as far as that's cheap: that's what makes it stand out on bark
      c += 0.5 * Math.min(0.02, under(m.s50, m.b50 + 0.04)) + 0.6 * m.burnt ** 2 + 0.05 * m.burnt;
      c += 0.004 * (S.lift / (S.lift < 0 ? 0.2 : 0.8)) ** 2 + 0.006 * (S.dim / 0.4) ** 2;
      // a dark spider is what its own light is for: a background that's bright enough already isn't brightened for its sake
      c += 2 * over(m.b50, Math.max(0.66, before.b50 + 0.02));
    }
    for (const k of AUTO_KEYS) c += 0.004 * ((S[k] - start[k]) / UNIT[k]) ** 2;
    return c;
  };
  const S = { ...start }, before = measure(S); let best = cost(S);
  const keys = dark ? AUTO_KEYS.filter(k => k !== 'blacks') : AUTO_KEYS, turn = lit ? ['lift', 'dim', ...keys] : keys;   // on black the black point is the preset's business
  for (let st = 0.25; st > 0.006; st /= 2) for (let round = 0; round < 6; round++) {
    let moved = false;
    for (const k of turn) {
      const [lo, hi] = REACH[k], d = st * (hi - lo);
      for (const sg of [1, -1]) {
        const v = Math.min(start[k] + hi, Math.max(start[k] + lo, S[k] + sg * d)), w = LIMITS[k] ? Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v)) : v;
        if (Math.abs(w - S[k]) < 1e-9) continue;
        const T = { ...S, [k]: w }, c = cost(T);
        if (c < best - 1e-7) { best = c; S[k] = w; moved = true; break; }
      }
    }
    if (!moved) break;
  }
  const adj = {}, values = {};
  for (const k of keys) { const a = Math.round(adjFor(k, base[k], S[k]) * 100) / 100; adj[k] = Math.abs(a) < 0.015 ? 0 : a; values[k] = applyAdj(k, base[k], adj[k]); }
  if (!lit) return { adj, dark, values, before, after: measure({ ...S, ...values }) };
  const lift = Math.round(S.lift * 20) / 20, dim = Math.round(S.dim * 20) / 20;
  return { adj, dark, values, before, after: measure({ ...S, ...values, lift, dim }), lift, dim, top };
}
