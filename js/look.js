// Look = a starting preset (Natural / Spood pop / none) + your own tweaks on top + an Off switch.
// Tweaks are stored as -1…+1 per slider, where 0 means "exactly what the preset gives".
//   +1 pushes the setting to its maximum, -1 to its minimum, so every slider position does something
//   and the slider always starts in the middle (or at the left for effects that can't go below zero).
// resolveLook() turns this into the absolute numbers the renderer uses.

// Absolute limits of each setting (what the renderer accepts). Look v2 (Dec 2026): sharpening, texture and smoothing
// are 0…1 of a much stronger effect than before, sized relative to the picture so preview = export; "Detail size" is
// gone (it's picked automatically); exposure is in stops with a highlight shoulder.
// Look v3 (17 Dec 2026): real white balance (temperature in mireds along the daylight/tungsten line, tint across it,
// a tap-to-pick white), whites and blacks, an 8-colour mixer, shadow / midtone / highlight colour wheels, vignette.
export const HSL_BANDS = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'];
// band centres as OKLab hue angles (°): sRGB red 29°, orange (1, .5, 0) 53°, yellow 110°, green 142°, cyan 195°,
// blue 264°, violet (.5, 0, 1) 294°, magenta 328°; nudged so that leaf greens (~136°) sit squarely in green.
export const HSL_CENTRES = [25, 58, 100, 140, 195, 258, 295, 335];
const HSL_KEYS = HSL_BANDS.flatMap(b => [`${b}Hue`, `${b}Sat`, `${b}Lum`]);
export const GRADE_KEYS = ['shadeX', 'shadeY', 'midX', 'midY', 'lightX', 'lightY'];
export const LIMITS = {
  temp: [-1, 1], wbTint: [-1, 1],
  cas: [0, 1], detail: [0, 1], denoise: [0, 1],
  exposure: [-2, 2], contrast: [-0.5, 0.6], shadows: [-0.5, 1], highlights: [-0.5, 1], whites: [-1, 1], blacks: [-1, 1],
  clarity: [-1, 1], glow: [0, 1],   // 23 Dec 2026: local contrast that leaves outlines alone; bloom from the bright parts
  saturation: [-1, 1], vibrance: [-0.5, 1.5],
  ...Object.fromEntries(HSL_KEYS.map(k => [k, [-1, 1]])),
  ...Object.fromEntries(GRADE_KEYS.map(k => [k, [-1, 1]])),
  vignette: [-1, 1],
};
export const KEYS = Object.keys(LIMITS);
const ZERO = Object.fromEntries(KEYS.map(k => [k, 0]));

// The picture untouched: no sharpening, no colour, no tone changes.
export const NEUTRAL = Object.freeze({ ...ZERO });
const NATURAL = {
  ...ZERO, cas: 0.3, detail: 0.25, denoise: 0.2,
  contrast: 0.05, shadows: 0.15, highlights: 0.2, saturation: 0.1, vibrance: 0.25,
};
export const NATURAL_LOOK = Object.freeze({ ...NATURAL });
export const PRESETS = {
  natural: { ...NATURAL },
  pop: { ...NATURAL, cas: 0.5, detail: 0.6, denoise: 0.35, contrast: 0.12, shadows: 0.25, highlights: 0.3, saturation: 0.15, vibrance: 0.45 },
  // UV fluorescence on a black background (Dec 2026, tuned on a 396 nm torch clip): true black background (Blacks pull the
  // compression noise in the dark down to 0), bright glow calmed so its colour shows, stronger colour, but the pale mint
  // patches kept from going blotchy cyan (the colour is stored at half resolution): aquas desaturated and nudged green,
  // greens nudged towards lime. = Natural with Exposure −5, Contrast +15, Calm bright areas +30, Blacks −50,
  // Saturation +15, Vibrance +30, Aqua hue −30 / saturation −45, Green hue −20, a little more Smooth background, and
  // (23 Dec) a little Glow.
  uv: { ...NATURAL, denoise: 0.3, exposure: -0.1, contrast: 0.1325, highlights: 0.44, blacks: -0.5, saturation: 0.235, vibrance: 0.625, aquaHue: -0.3, aquaSat: -0.45, greenHue: -0.2, glow: 0.25 },
};

// ── white balance ──
// temp ±1 = ±TEMP_MIRED mireds. + = warmer: what a clip filmed with the camera set too cool needs. A clip filmed at
// 4000 K that should look like 5000 K needs 1e6/4000 − 1e6/5000 = 50 mireds (temp = 0.33). The correction is a
// von Kries (Bradford) adaptation between two points on the Planckian locus 50 mireds apart, scaled so a neutral
// grey keeps its brightness; it only depends (to within ~1%) on the mired difference, so it's built at 5000 K.
// wbTint ±1 = ±TINT_DUV off the locus: + = pinker (magenta), − = greener.
export const TEMP_MIRED = 150, TINT_DUV = 0.02;
const planckUV = T => [
  (0.860117757 + 1.54118254e-4 * T + 1.28641212e-7 * T * T) / (1 + 8.42420235e-4 * T + 7.08145163e-7 * T * T),
  (0.317398726 + 4.22806245e-5 * T + 4.20481691e-8 * T * T) / (1 - 2.89741816e-5 * T + 1.61456053e-7 * T * T)];
function whiteXYZ(T, duv) {
  const [u, v] = planckUV(T), [u2, v2] = planckUV(T + 1), du = u2 - u, dv = v2 - v, L = Math.hypot(du, dv);
  let nu = -dv / L, nv = du / L; if (nv < 0) { nu = -nu; nv = -nv; }   // unit normal towards green (+v)
  const U = u + duv * nu, V = v + duv * nv, d = 2 * U - 8 * V + 4, x = 3 * U / d, y = 2 * V / d;
  return [x / y, 1, (1 - x - y) / y];
}
const BRAD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const S2X = [0.4124, 0.3576, 0.1805, 0.2126, 0.7152, 0.0722, 0.0193, 0.1192, 0.9505];
const mm = (A, B) => { const C = new Array(9); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[3 * i + j] = A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]; return C; };
const mvec = (A, v) => [0, 1, 2].map(i => A[3 * i] * v[0] + A[3 * i + 1] * v[1] + A[3 * i + 2] * v[2]);
function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m, A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
  return [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map(x => x / det);
}
const BRAD_I = inv3(BRAD), S2X_I = inv3(S2X), FWD = mm(BRAD, S2X), BACK = mm(S2X_I, BRAD_I);
const DST = mvec(BRAD, whiteXYZ(5000, 0));
// Row-major 3×3 for linear sRGB; identity at 0, 0.
export function wbMatrix(temp, tint) {
  if (!temp && !tint) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const src = mvec(BRAD, whiteXYZ(1e6 / (200 + temp * TEMP_MIRED), -tint * TINT_DUV));
  const D = [src[0] / DST[0], 0, 0, 0, src[1] / DST[1], 0, 0, 0, src[2] / DST[2]];
  const M = mm(BACK, mm(D, FWD));
  const Y = 0.2126 * (M[0] + M[1] + M[2]) + 0.7152 * (M[3] + M[4] + M[5]) + 0.0722 * (M[6] + M[7] + M[8]);
  return M.map(x => x / Y);
}
// The temperature setting that fixes "filmed at kFilmed, should look like kWanted" (clamped to the slider).
export const tempFor = (kFilmed, kWanted) => Math.max(-1, Math.min(1, (1e6 / kFilmed - 1e6 / kWanted) / TEMP_MIRED));
// …and back: with the slider at `temp`, a clip that should look like kWanted was filmed at this many kelvin.
export const filmedAt = (temp, kWanted) => 1e6 / (1e6 / kWanted + temp * TEMP_MIRED);
// Tap-to-pick white: the temp / tint that make this colour (linear sRGB, before the look) neutral grey.
// Returns { temp, tint, clamped } or null if the colour is too dark / too bright to judge.
export function neutralise(lin) {
  const Y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  if (!(Y > 0.004) || Math.max(...lin) > 0.995) return null;
  // colourfulness after correction: log-chromaticity distance from grey (scale-free, smooth)
  const cost = (t, n) => {
    const c = mvec(wbMatrix(t, n), lin).map(x => Math.log(Math.max(x, 1e-6)));
    const m = (c[0] + c[1] + c[2]) / 3;
    return (c[0] - m) ** 2 + (c[1] - m) ** 2 + (c[2] - m) ** 2;
  };
  let best = [0, 0], bc = cost(0, 0);
  for (let t = -1.6; t <= 1.6001; t += 0.05) for (let n = -1.6; n <= 1.6001; n += 0.05) { const c = cost(t, n); if (c < bc) { bc = c; best = [t, n]; } }
  for (let s = 0.025; s > 0.0004; s /= 2) {   // refine
    let moved = true;
    while (moved) {
      moved = false;
      for (const [dt, dn] of [[s, 0], [-s, 0], [0, s], [0, -s]]) { const c = cost(best[0] + dt, best[1] + dn); if (c < bc - 1e-12) { bc = c; best = [best[0] + dt, best[1] + dn]; moved = true; } }
    }
  }
  const temp = Math.max(-1, Math.min(1, best[0])), tint = Math.max(-1, Math.min(1, best[1]));
  return { temp, tint, clamped: temp !== best[0] || tint !== best[1] };
}

// The first look (until Dec 2026), only to read looks saved as absolute numbers in its units.
const V1 = (() => {
  const limits = { cas: [0, 1], detail: [0, 2.5], radius: [0.6, 4], denoise: [0, 1], exposure: [-2, 2], contrast: [-0.5, 0.6], shadows: [-0.5, 1],
    highlights: [-0.5, 1], saturation: [-1, 1], vibrance: [-0.5, 1.5], warmth: [-1, 1], tint: [-1, 1] };
  const neutral = { cas: 0, detail: 0, radius: 1.5, denoise: 0, exposure: 0, contrast: 0, shadows: 0, highlights: 0, saturation: 0, vibrance: 0, warmth: 0, tint: 0 };
  const natural = { cas: 0.35, detail: 0.6, radius: 1.6, denoise: 0.15, exposure: 0, contrast: 0.05, shadows: 0.15, highlights: 0.2, saturation: 0.1, vibrance: 0.25, warmth: 0, tint: 0 };
  const pop = { ...natural, cas: 0.55, detail: 1.1, radius: 1.4, denoise: 0.25, contrast: 0.12, shadows: 0.25, highlights: 0.3, saturation: 0.15, vibrance: 0.45 };
  return { limits, neutral, natural, pop, keys: Object.keys(limits) };
})();
// Looks v1/v2 had "Cool ↔ warm" (warmth) and "Green ↔ pink" (tint) as plain channel gains: red ×(1 + 0.15w),
// blue ×(1 − 0.15w); green ×(1 − 0.12t), red and blue ×(1 + 0.06t). Matched on the red/blue and green/(red·blue)
// balance of a grey: full warmth ≈ 29 mireds (so it couldn't even fix 4000 K → 5000 K, 50 mireds), full tint ≈ 0.01 Duv.
const OLD_WARMTH = 29 / TEMP_MIRED, OLD_TINT = 0.5;
function migrate(adj) {
  const out = { ...adj };
  if ('warmth' in out) { const w = +out.warmth; delete out.warmth; if (w && isFinite(w) && !('temp' in out)) out.temp = w * OLD_WARMTH; }
  if ('tint' in out) { const t = +out.tint; delete out.tint; if (t && isFinite(t) && !('wbTint' in out)) out.wbTint = t * OLD_TINT; }
  return out;
}

export const baseOf = look => (look && PRESETS[look.preset]) || NEUTRAL;
export const defaultLook = () => ({ preset: 'natural', off: false, adj: {} });
export const cloneLook = L => ({ preset: L.preset ?? null, off: !!L.off, adj: { ...(L.adj || {}) } });

// One setting: preset value moved by tweak a (-1…+1) towards the limit on that side.
export function applyAdj(key, base, a) {
  const [lo, hi] = LIMITS[key];
  if (!a) return base;
  return a > 0 ? base + a * (hi - base) : base + a * (base - lo);
}
// Inverse of applyAdj (used to read old-style saved looks).
export function adjFor(key, base, v, limits = LIMITS) {
  const [lo, hi] = limits[key];
  v = Math.min(hi, Math.max(lo, v));
  if (Math.abs(v - base) < 1e-9) return 0;
  return v > base ? (hi > base ? (v - base) / (hi - base) : 0) : (base > lo ? (v - base) / (base - lo) : 0);
}
// True if this slider can't go below the preset's value (e.g. sharpening when the preset has none).
export const oneSided = (key, base) => base[key] <= LIMITS[key][0] + 1e-9;

export function resolveLook(L) {
  if (!L) return { ...PRESETS.natural };
  if (L.off) return { ...NEUTRAL };
  const base = baseOf(L), o = {};
  for (const k of KEYS) o[k] = applyAdj(k, base[k], L.adj[k] || 0);
  return o;
}
export const hasTweaks = L => KEYS.some(k => Math.abs(L.adj[k] || 0) > 1e-6);

// Accept a look in any format ever saved (new style, or old absolute numbers) and return a new-style look.
export function normLook(x) {
  if (!x || typeof x !== 'object') return defaultLook();
  if ('adj' in x || 'preset' in x) {
    const L = { preset: PRESETS[x.preset] ? x.preset : null, off: !!x.off, adj: {} }, adj = migrate(x.adj || {});
    for (const k of KEYS) { const a = +adj[k]; if (a && isFinite(a)) L.adj[k] = Math.max(-1, Math.min(1, a)); }
    return L;
  }
  // Old style: absolute numbers (looks saved before presets existed, so in the first look's units). Pick the preset it
  // matches best and keep the difference as slider positions, measured against that first look's presets and limits
  // so "a bit more than Spood pop" stays "a bit more than Spood pop".
  const abs = { ...V1.neutral };
  for (const k of V1.keys) if (typeof x[k] === 'number' && isFinite(x[k])) abs[k] = x[k];
  const dist = B => V1.keys.reduce((s, k) => s + Math.abs(abs[k] - B[k]) / (V1.limits[k][1] - V1.limits[k][0]), 0);
  const cands = [['natural', V1.natural], ['pop', V1.pop], [null, V1.neutral]];
  const [preset, base] = cands.reduce((b, c) => dist(c[1]) < dist(b[1]) - 1e-9 ? c : b);
  const old = {};
  for (const k of V1.keys) { const a = adjFor(k, base[k], abs[k], V1.limits); if (Math.abs(a) > 1e-6) old[k] = a; }
  const adj = migrate(old), L = { preset, off: false, adj: {} };
  for (const k of KEYS) if (adj[k]) L.adj[k] = Math.max(-1, Math.min(1, adj[k]));
  return L;
}
