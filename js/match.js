// Matching clips to each other (pure maths, no DOM): how much brighter and warmer or cooler one clip has to be so that the
// same spider looks the same in both. Clips of one spider often have nothing else in common (one on dark metal, the next
// against bright leaves), so only what's in focus is compared, and colours found in one clip but not the other are ignored.
import { neutralise } from './look.js';
import { toLin } from './light.js';

const LUT = Float32Array.from({ length: 256 }, (_, v) => toLin(v / 255)), FLOOR = 0.008;
export const POINTS = 1000;
export const MAX = { ev: 1.5, wb: 0.45 };
// What's in focus, as about POINTS colours in linear light. frames: [{ rgb, subj (RGBA; red = in focus), w, h }]
export function subjectPoints(frames, count = POINTS) {
  const at = [];
  for (const [k, f] of frames.entries()) for (let i = 0; i < f.w * f.h; i++) {
    const p = 4 * i; if (f.subj[p] < 128) continue;
    const m = Math.max(f.rgb[p], f.rgb[p + 1], f.rgb[p + 2]); if (m < 10 || m > 251) continue;   // too dark to have a colour, or blown
    at.push(k, i);
  }
  const n = at.length / 2; if (n < 400) return null;   // hardly anything in focus
  const out = [], step = Math.max(1, n / count);
  for (let j = step / 2; j < n; j += step) {
    const q = 2 * Math.floor(j), f = frames[at[q]], i = at[q + 1], x = i % f.w, y = (i - x) / f.w; let r = 0, g = 0, b = 0, c = 0;
    for (let v = Math.max(0, y - 1); v <= Math.min(f.h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(f.w - 1, x + 1); u++) { const p = 4 * (v * f.w + u); r += LUT[f.rgb[p]]; g += LUT[f.rgb[p + 1]]; b += LUT[f.rgb[p + 2]]; c++; }
    out.push([r / c, g / c, b / c]);
  }
  return out;
}
// Points under a light changed by d = [stops, log2 red/green, log2 blue/green] → [brightness, red/green, blue/green], all log2
function lit(P, d) {
  const gr = 2 ** (d[0] + d[1]), gg = 2 ** d[0], gb = 2 ** (d[0] + d[2]), o = new Float32Array(3 * P.length);
  for (let i = 0; i < P.length; i++) {
    const r = Math.min(1, P[i][0] * gr) + FLOOR, g = Math.min(1, P[i][1] * gg) + FLOOR, b = Math.min(1, P[i][2] * gb) + FLOOR;
    o[3 * i] = Math.log2(0.2126 * r + 0.7152 * g + 0.0722 * b); o[3 * i + 1] = Math.log2(r / g); o[3 * i + 2] = Math.log2(b / g);
  }
  return o;
}
// a colour that fills the picture shouldn't outvote the rest: each point counts by one over the root of how crowded its colour is
function crowd(X) {
  const n = X.length / 3, w = new Float32Array(n); let s = 0;
  for (let i = 0; i < n; i++) { let d = 0; for (let j = 0; j < n; j++) { const u = X[3 * i + 1] - X[3 * j + 1], v = X[3 * i + 2] - X[3 * j + 2]; d += Math.exp(-(u * u + v * v) / 0.08); } w[i] = 1 / Math.sqrt(d); s += w[i]; }
  return w.map(v => v / s);
}
// How alike two sets of colours are: every pair counts by how close it is in colour (sc) and, loosely, brightness (sy)
function overlap(X, wx, Y, wy, sc, sy) {
  const kc = 1 / (2 * sc * sc), ky = 1 / (2 * sy * sy); let tot = 0;
  for (let i = 0; i < wx.length; i++) {
    let q = 0; const a = X[3 * i], b = X[3 * i + 1], c = X[3 * i + 2];
    for (let j = 0; j < wy.length; j++) { const v = Y[3 * j + 1] - b, w = Y[3 * j + 2] - c, u = Y[3 * j] - a, e = (v * v + w * w) * kc + u * u * ky; if (e < 6) q += wy[j] * Math.exp(-e); }
    tot += wx[i] * q;
  }
  return tot;
}
// For each colour the two share: how much brighter it is in Y than in X on average, over all of them
function brighter(X, wx, Y, wy, sc) {
  const k = 1 / (2 * sc * sc), got = [];
  for (let i = 0; i < wx.length; i++) {
    const b = X[3 * i + 1], c = X[3 * i + 2]; let q = 0, m = 0, Q = 0, M = 0;
    for (let j = 0; j < wy.length; j++) { const v = Y[3 * j + 1] - b, w = Y[3 * j + 2] - c, e = (v * v + w * w) * k; if (e < 6) { const g = wy[j] * Math.exp(-e); q += g; m += g * Y[3 * j]; } }
    for (let j = 0; j < wx.length; j++) { const v = X[3 * j + 1] - b, w = X[3 * j + 2] - c, e = (v * v + w * w) * k; if (e < 6) { const g = wx[j] * Math.exp(-e); Q += g; M += g * X[3 * j]; } }
    if (q > 0.15 * Q) got.push([m / q - M / Q, wx[i] * Math.min(1, q / Q)]);   // (a colour the other clip hardly has says nothing)
  }
  // the middle half of them, so one odd colour (a shiny patch turned to the light) doesn't decide
  got.sort((x, y) => x[0] - y[0]); const all = got.reduce((x, g) => x + g[1], 0); if (!all) return 0;
  let acc = 0, s = 0, n = 0; for (const [d, w] of got) { const lo = Math.max(acc, 0.25 * all), hi = Math.min(acc + w, 0.75 * all); if (hi > lo) { s += d * (hi - lo); n += hi - lo; } acc += w; }
  return s / n;
}
// The change of light that makes clip A's subject look like clip B's: { ev (stops), rg, bg (log2 of red/green, blue/green),
// fit: how alike they are then, 0…1 }, or null when either has nothing in focus.
export function matchShift(A, B, colour = true) {
  if (!A || !B) return null;
  const Y = lit(B, [0, 0, 0]), wy = crowd(Y), wx0 = crowd(lit(A, [0, 0, 0])), hold = d => Math.exp(-0.25 * (d[1] ** 2 + d[2] ** 2));
  const settle = d => {   // brightness, then colour, in turn: each depends a little on the other
    for (let it = 0; it < 8; it++) {
      const was = d.slice();
      for (let k = 0; k < 3; k++) { const m = brighter(lit(A, d), wx0, Y, wy, 0.3); d[0] = Math.max(-MAX.ev, Math.min(MAX.ev, d[0] + m)); if (Math.abs(m) < 0.01) break; }
      if (!colour) break;
      const f = e => overlap(lit(A, e), wx0, Y, wy, 0.2, 0.8) * hold(e); let q = f(d);
      for (let st = it ? 0.05 : 0.16; st > 0.006; st /= 2) for (let moved = true, n = 0; moved && n < 8; n++) {
        moved = false;
        for (const [i, g] of [[1, st], [1, -st], [2, st], [2, -st]]) { const e = d.slice(); e[i] += g; if (Math.abs(e[i]) > MAX.wb) continue; const v = f(e); if (v > q * (1 + 1e-6)) { q = v; d = e; moved = true; } }
      }
      if (Math.hypot(d[0] - was[0], d[1] - was[1], d[2] - was[2]) < 0.015) break;
    }
    return d;
  };
  const d = settle([0, 0, 0]), X = lit(A, d), o = (P, p, Q, q) => overlap(P, p, Q, q, 0.25, 0.6);
  return { ev: d[0], rg: d[1], bg: d[2], fit: Math.min(1, o(X, wx0, Y, wy) / Math.sqrt(o(X, wx0, X, wx0) * o(Y, wy, Y, wy))) };
}
// A colour shift as the look's Temperature and Tint
export function shiftToWB(rg, bg) {
  if (Math.abs(rg) + Math.abs(bg) < 0.004) return { temp: 0, wbTint: 0 };
  const n = neutralise([0.18 * 2 ** -rg, 0.18, 0.18 * 2 ** -bg]);
  return n ? { temp: n.temp, wbTint: n.tint } : { temp: 0, wbTint: 0 };
}
