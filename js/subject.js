// Where the spider is (js/app/lighttools.js uses it to light the clip). Maths, plus finder(), which runs the
// network in background threads.
//
// 1. A small network that finds "the thing the picture is of" (U²-Net-p, tools/subject-net) looks at a couple of frames a
//    second. It sees camouflaged spiders on bark and comes back empty when the spider has left. What it can't know is which
//    of two things is the animal: a spider on a stem is one lump to it.
// 2. A tap on the spider settles that: followTap() learns its colours there and follows it through the clip. (Telling them
//    apart by what moves on its own was tried: right for a spider on a stem, wrong for most others.)
// 3. buildTrack() keeps small masks, agreeing over time; maskAt() gives the mask at any moment, carried along with the
//    camera and the spider between the frames that were looked at.
// Coordinates as in js/core.js: origin at the middle of the filmed picture, height = 1, y down; C maps frame → world.
import { invert } from './core.js';
import { toLin } from './light.js';

const LIN = Float32Array.from({ length: 256 }, (_, v) => toLin(v / 255));
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x), smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const quant = (v, q) => { const a = Float64Array.from(v).sort(); return a.length ? a[clamp(Math.floor(q * a.length), 0, a.length - 1)] : NaN; };

// The size the network looks at: the picture's own shape (squashing it to a square finds less), about 100 000 pixels.
export function lookSize(aspect, area = 320 * 320) {
  const k = Math.sqrt(area / aspect), r = x => Math.max(32, Math.round(x / 8) * 8); return [r(k * aspect), r(k)];
}
// Kept from each look, small enough to save with the edit: px = red, green, blue (averaged as light, then coded again) and
// the average coded brightness; net = the network's mask. rgba: w × h pixels → gw × gh.
const CODE = Uint8Array.from({ length: 4096 }, (_, i) => { const v = i / 4095; return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)); });
export function small(rgba, mask, w, h, gw, gh) {
  const n = gw * gh, s = new Float32Array(5 * n), c = new Float32Array(n), px = new Uint8Array(4 * n), net = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const Y = Math.min(gh - 1, Math.floor(y * gh / h)) * gw;
    for (let x = 0; x < w; x++) { const g = Y + Math.min(gw - 1, Math.floor(x * gw / w)), i = 4 * (y * w + x), j = 5 * g; s[j] += LIN[rgba[i]]; s[j + 1] += LIN[rgba[i + 1]]; s[j + 2] += LIN[rgba[i + 2]]; s[j + 3] += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]; s[j + 4] += mask ? mask[y * w + x] : 0; c[g]++; }
  }
  for (let i = 0; i < n; i++) { const k = 1 / (c[i] || 1); for (let q = 0; q < 3; q++) px[4 * i + q] = CODE[Math.min(4095, Math.round(4095 * s[5 * i + q] * k))]; px[4 * i + 3] = Math.round(s[5 * i + 3] * k); net[i] = Math.round(s[5 * i + 4] * k); }
  return { px, net };
}
// …and opened up again for the maths: OKLab, coded brightness (V, 0…255) and mask (0…1), a plane each
export function grid(px, net, w, h) {
  const n = w * h, L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), V = new Float32Array(n), m = Float32Array.from(net, v => v / 255);
  for (let i = 0; i < n; i++) {
    const r = LIN[px[4 * i]], g = LIN[px[4 * i + 1]], b = LIN[px[4 * i + 2]]; V[i] = px[4 * i + 3];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), M = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), q = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    L[i] = 0.2104542553 * l + 0.7936177850 * M - 0.0040720468 * q; A[i] = 1.9779984951 * l - 2.4285922050 * M + 0.4505937099 * q; B[i] = 0.0259040371 * l + 0.7827717662 * M - 0.8086757660 * q;
  }
  return { w, h, L, A, B, V, m };
}
export const gridSize = (aspect, long) => (aspect >= 1 ? [long, Math.max(8, Math.round(long / aspect))] : [Math.max(8, Math.round(long * aspect)), long]);

function blur(src, w, h, r) {   // three box passes ≈ a Gaussian of σ ≈ r
  let a = Float32Array.from(src), b = new Float32Array(a.length); r = Math.max(1, Math.round(r));
  for (let p = 0; p < 2; p++) {
    for (let y = 0; y < h; y++) { let s = 0; const o = y * w; for (let x = -r; x <= r; x++) s += a[o + clamp(x, 0, w - 1)]; for (let x = 0; x < w; x++) { b[o + x] = s / (2 * r + 1); s += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)]; } }
    for (let x = 0; x < w; x++) { let s = 0; for (let y = -r; y <= r; y++) s += b[clamp(y, 0, h - 1) * w + x]; for (let y = 0; y < h; y++) { a[y * w + x] = s / (2 * r + 1); s += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x]; } }
  }
  return a;
}
export const samp = (P, w, h, x, y) => {   // bilinear, NaN outside
  if (!(x >= 0 && y >= 0 && x <= w - 1 && y <= h - 1)) return NaN;
  const i = Math.min(w - 2, x | 0), j = Math.min(h - 2, y | 0), u = x - i, v = y - j, o = j * w + i; return (P[o] * (1 - u) + P[o + 1] * u) * (1 - v) + (P[o + w] * (1 - u) + P[o + w + 1] * u) * v;
};
// Colours in 8 × 12 × 12 boxes, softly
const NL = 8, NC = 12, bin = (g, i) => clamp(g.L[i] * NL | 0, 0, NL - 1) * NC * NC + clamp((g.A[i] + 0.24) / 0.48 * NC | 0, 0, NC - 1) * NC + clamp((g.B[i] + 0.24) / 0.48 * NC | 0, 0, NC - 1);
function soften(H) {
  let a = H; for (const st of [NC * NC, NC, 1]) { const b = new Float64Array(a.length), N = st === NC * NC ? NL : NC; for (let i = 0; i < a.length; i++) { const p = Math.floor(i / st) % N; b[i] = 0.5 * a[i] + (p ? 0.25 * a[i - st] : 0) + (p < N - 1 ? 0.25 * a[i + st] : 0); } a = b; }
  let s = 0; for (const v of a) s += v; if (s > 0) for (let i = 0; i < a.length; i++) a[i] /= s; return a;
}
// Which colours are the animal's, from a tap on it: { k, x, y } in grid pixels of frame k. What's round the tap is it; what's
// well away from it isn't, above all what the network picked there (the stem it sits on). Per colour box, 0…1.
function tapColours(g, tap, R) {
  const yes = new Float64Array(NL * NC * NC), no = new Float64Array(NL * NC * NC);
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) { const i = y * g.w + x, d = Math.hypot(x - tap.x, y - tap.y) / R, b = bin(g, i); if (d < 1.3) yes[b] += Math.exp(-1.5 * d * d); else if (d > 2.6) no[b] += 0.05 + g.m[i]; }
  const Y = soften(yes), N = soften(no); return Float32Array.from(Y, (v, i) => v / (v + N[i] + 1e-6));
}
// How bright the subject is in one frame: the middle value of v (a plane) where the mask is; NaN when there's hardly any of it
export function levelOf(v, m, least = 0.0008) {
  const H = new Float64Array(1024); let s = 0, top = 0; for (let i = 0; i < v.length; i++) top = Math.max(top, v[i]); if (!(top > 0)) return NaN;
  for (let i = 0; i < v.length; i++) if (m[i] > 0.25) { H[Math.min(1023, v[i] / top * 1023 | 0)] += m[i]; s += m[i]; }
  if (s < least * v.length) return NaN;
  let a = 0; for (let b = 0; b < 1024; b++) { if (a + H[b] >= s / 2) return (b + (s / 2 - a) / (H[b] || 1)) / 1023 * top; a += H[b]; } return top;
}
// The separate shapes in a mask: their pixels and total
function pieces(m, w, h, thr) {
  const seen = new Uint8Array(w * h), out = [];
  for (let i0 = 0; i0 < w * h; i0++) {
    if (seen[i0] || m[i0] <= thr) continue;
    const px = [i0]; seen[i0] = 1; let a = 0;
    for (let c = 0; c < px.length; c++) {
      const i = px[c], x = i % w, y = (i / w) | 0; a += m[i];
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && !seen[j] && m[j] > thr) { seen[j] = 1; px.push(j); }
    }
    out.push({ px, a });
  }
  return out;
}
// Is what the network picked at the tap the animal alone? (Compact, not running out of the frame.) Then it's kept whole.
function alone(g, tap, R) {
  const { w, h, m } = g, q = pieces(m, w, h, 0.4).find(q => q.px.some(i => Math.hypot(i % w - tap.x, (i / w | 0) - tap.y) < 0.6 * R)); if (!q) return false;
  let sx = 0, sy = 0, s2 = 0, edge = 0; const a = q.px.length;
  for (const i of q.px) { const x = i % w, y = (i / w) | 0; sx += x; sy += y; s2 += x * x + y * y; if (!x || !y || x === w - 1 || y === h - 1) edge++; }
  return Math.sqrt(Math.max(0, s2 / a - (sx / a) ** 2 - (sy / a) ** 2)) < 0.32 * Math.min(w, h) && edge < 0.03 * 2 * (w + h);
}
// The masks with only the tapped animal in them: its colours, near where it was a moment ago (the camera's own movement
// taken out), working outwards in time from the tap. Where the network sees nothing at the tap, a soft patch round it stands in (that look only).
export function followTap(G, cams, tap) {
  const { w, h } = G[0], n = w * h, out = G.map(() => new Float32Array(n)), R0 = 0.09 * Math.min(w, h), whole = alone(G[tap.k], tap, R0), table = whole ? null : tapColours(G[tap.k], tap, R0);
  const toWorld = (k, x, y) => { const X = (x + 0.5 - w / 2) / h, Y = (y + 0.5) / h - 0.5, C = cams[k]; return [C[0] * X - C[1] * Y + C[2], C[1] * X + C[0] * Y + C[3]]; };
  const toFrame = (k, X, Y) => { const I = invert(cams[k]); return [(I[0] * X - I[1] * Y + I[2]) * h + w / 2 - 0.5, (I[1] * X + I[0] * Y + I[3] + 0.5) * h - 0.5]; };
  const start = { at: toWorld(tap.k, tap.x, tap.y), size: R0 };
  const step = (k, was) => {
    const g = G[k], [cx, cy] = toFrame(k, ...was.at), p = new Float32Array(n), m = out[k]; let s = null;
    if (table) { for (let i = 0; i < n; i++) p[i] = table[bin(g, i)]; s = blur(p, w, h, Math.max(1, h / 60)); }
    for (let i = 0; i < n; i++) p[i] = g.m[i] * (s ? smooth(0.35, 0.6, s[i]) : 1);
    // the shapes that reach to where it was; if there are none (it jumped, or was hidden), the biggest anywhere
    const few = was.area ? 0.15 * was.area : 0.15 * R0 * R0, near = 1.2 * was.size + 0.02 * h, shapes = pieces(p, w, h, 0.3); let keep = shapes.filter(q => q.px.some(i => Math.hypot(i % w - cx, (i / w | 0) - cy) < near)), sum = keep.reduce((v, q) => v + q.a, 0);
    if (sum < few && was.area) {
      const like = shapes.filter(q => q.a > 0.3 * was.area && q.a < 3 * was.area && (!table || q.px.every(i => i % w && i >= w && i % w < w - 1 && i < n - w)));   // (colours alone: not something running out of the frame)
      keep = like.length ? [like.reduce((q, r) => (r.a > q.a ? r : q))] : []; sum = like.length ? keep[0].a : 0;
    }
    m.fill(0);
    if (sum >= few) {
      let a = 0, sx = 0, sy = 0, sr = 0;
      for (const q of keep) for (const i of q.px) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const x = i % w + dx, y = (i / w | 0) + dy; if (x >= 0 && y >= 0 && x < w && y < h) m[y * w + x] = p[y * w + x]; }   // with their soft rim
      for (let i = 0; i < n; i++) if (m[i]) { a += m[i]; sx += m[i] * (i % w); sy += m[i] * (i / w | 0); } sx /= a; sy /= a;
      for (let i = 0; i < n; i++) if (m[i]) sr += m[i] * ((i % w - sx) ** 2 + ((i / w | 0) - sy) ** 2);
      return { at: toWorld(k, sx, sy), size: 0.4 * was.size + 0.6 * clamp(Math.sqrt(sr / a), 0.02 * h, 0.22 * h), area: 0.5 * a + 0.5 * (was.area || a), blind: false };
    }
    if (was.blind && k === tap.k) for (let i = 0; i < n; i++) m[i] = 0.8 * Math.exp(-0.5 * (Math.hypot(i % w - cx, (i / w | 0) - cy) / (0.8 * was.size)) ** 2) * (s ? smooth(0.35, 0.6, s[i]) : 1);   // the network can't see this one: a soft patch round the spot, which remember() finds again in the other looks
    return was;
  };
  const first = step(tap.k, { ...start, area: 0, blind: true });
  let q = first; for (let k = tap.k + 1; k < G.length; k++) q = step(k, q);
  q = first; for (let k = tap.k - 1; k >= 0; k--) q = step(k, q);
  return out;
}

// ───────────── over time ─────────────
const spread = v => { const a = v.filter(x => x === x); return a.length ? quant(a, 0.9) - quant(a, 0.1) : 0; };
const mid3 = v => v.map((x, i) => (x === x ? quant([v[i - 1], x, v[i + 1]].filter(y => y === y), 0.5) : x));
// Is evening out the exposure right for this clip? Only when it steadies the subject and doesn't unsettle the rest: a dark
// spider turning, or sun moving over the bark behind it, can read as the exposure moving. subj / pic: brightness of the
// subject and of the whole picture per look (stops, NaN = no subject), shift: what evening out would add (stops).
// sure: the share of frames compared with one from long before (js/expo.js): without those a slow drift can't be ruled out.
export function evenHelps(subj, pic, shift, swing, sure = 1) {
  if (!(swing >= 0.3) || !(sure >= 0.09)) return false;
  const a = mid3(subj), b = mid3(subj.map((v, i) => v + shift[i])); if (a.filter(x => x === x).length < 3) return false;
  return spread(b) < spread(a) - 0.05 && spread(pic.map((v, i) => v + shift[i])) < spread(pic) + 0.05;
}
// The ride: what's still uneven on the subject after that, but only what lasts. t: seconds, v: its brightness (stops, NaN =
// not there). Least total variation (a change shorter than about 2 × LASTS s, however big, isn't followed; it's a
// turn, a glint, a blurred moment), then changes under a quarter of a stop or so are left alone. Returns stops to add per look.
const LASTS = 0.9, FOLLOW = 0.75, MOST = 1;
export function ride(t, v, { from = 0.12, full = 0.35, follow = FOLLOW, most = MOST } = {}) {
  const n = t.length, on = v.map(x => x === x), r = new Float64Array(n); if (on.filter(Boolean).length < 4) return r;
  const lv = quant(v.filter(x => x === x), 0.5), dt = t.map((x, i) => 0.5 * ((t[Math.min(n - 1, i + 1)] ?? x) - (t[Math.max(0, i - 1)] ?? x)) || 0.3);
  const D = new Float64Array(n), U = new Float64Array(n), y = new Float64Array(n); r.fill(lv);
  for (let it = 0; it < 80; it++) {   // L1 fit + L1 changes, as repeated weighted least squares
    for (let i = 0; i < n; i++) { const w = on[i] ? dt[i] / Math.max(0.02, Math.abs(v[i] - r[i])) : 0; D[i] = w + 1e-6; y[i] = (on[i] ? w * v[i] : 0) + 1e-6 * lv; U[i] = 0; }
    for (let i = 0; i < n - 1; i++) { const w = (Math.min(t[i] - t[0], t[n - 1] - t[i + 1]) < 2 * LASTS ? 2 : 1) * LASTS / Math.max(0.02, Math.abs(r[i + 1] - r[i])); D[i] += w; D[i + 1] += w; U[i] = -w; }
    for (let i = 1; i < n; i++) { const f = U[i - 1] / D[i - 1]; D[i] -= f * U[i - 1]; y[i] -= f * y[i - 1]; }
    r[n - 1] = y[n - 1] / D[n - 1]; for (let i = n - 2; i >= 0; i--) r[i] = (y[i] - U[i] * r[i + 1]) / D[i];
  }
  return r.map(x => { const d = lv - x; return clamp(follow * d * smooth(from, full, Math.abs(d)), -most, most); });
}
// A value per look → per frame time: straight lines between looks, rounded off over ±secs
export function overTime(t, v, times, secs = 0.35) {
  const at = x => { if (x <= t[0]) return v[0]; const n = t.length; if (x >= t[n - 1]) return v[n - 1]; let i = 0; while (t[i + 1] < x) i++; return v[i] + (v[i + 1] - v[i]) * (x - t[i]) / (t[i + 1] - t[i]); };
  return Float32Array.from(times, x => { let s = 0; for (let j = -4; j <= 4; j++) s += (5 - Math.abs(j)) * at(x + j / 4 * secs); return s / 25; });
}

// ───────────── colour ─────────────
// Phones change their white balance while filming, so a clip can start warm and end purple. The background tells: the same
// bits of it, seen in looks up to 12 s apart (lined up by the camera's movement, the spider left out), should have the same
// colour. The middle change of red/green and blue/green over all of them, for many pairs of looks, then the one colour per
// look that explains them all. Returns what to add per look, log2 { rg, bg }, only for changes that last (as in ride()).
export function holdColour(px, masks, at, w, h) {
  const K = px.length, zero = () => new Float64Array(K), out = { rg: zero(), bg: zero() }, E = []; if (K < 4) return out;
  const LG = Float32Array.from({ length: 256 }, (_, v) => Math.log2(LIN[v] + 1e-5));
  const pair = (p, r) => {
    const I = invert(at[r].C), A = at[p].C, a = I[0] * A[0] - I[1] * A[1], b = I[1] * A[0] + I[0] * A[1], e = I[0] * A[2] - I[1] * A[3] + I[2], f = I[1] * A[2] + I[0] * A[3] + I[3], u = [], v = [], P = px[p], Q = px[r]; let sp = 0, sq = 0, pp = 0, qq = 0, pq = 0;
    for (let y = 2; y < h; y += 3) for (let x = 2; x < w; x += 3) {
      const i = y * w + x; if (masks[p][i] > 60) continue;
      const X = (x + 0.5 - w / 2) / h, Y = (y + 0.5) / h - 0.5, x2 = Math.round((a * X - b * Y + e) * h + w / 2 - 0.5), y2 = Math.round((b * X + a * Y + f + 0.5) * h - 0.5); if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) continue;
      const j = y2 * w + x2; if (masks[r][j] > 60) continue; const p0 = P[4 * i], p1 = P[4 * i + 1], p2 = P[4 * i + 2], q0 = Q[4 * j], q1 = Q[4 * j + 1], q2 = Q[4 * j + 2];
      if (Math.max(p0, p1, p2, q0, q1, q2) > 242 || Math.min(p0, p1, p2, q0, q1, q2) < 14) continue;   // blown or nearly black: no colour to go by
      u.push(LG[q0] - LG[q1] - LG[p0] + LG[p1]); v.push(LG[q2] - LG[q1] - LG[p2] + LG[p1]);
      const a1 = LG[p1], b1 = LG[q1]; sp += a1; sq += b1; pp += a1 * a1; qq += b1 * b1; pq += a1 * b1;
    }
    // are these the same place at all? (A camera that has wandered from leaf to pipe reads as a colour change, a wild one.)
    const n = u.length, like = (pq - sp * sq / n) / Math.sqrt(Math.max(1e-9, (pp - sp * sp / n) * (qq - sq * sq / n)));
    return n < 150 || !(like > 0.75) ? null : { p, r, rg: quant(u, 0.5), bg: quant(v, 0.5), wide: quant(v, 0.75) - quant(v, 0.25) };
  };
  for (let p = 0; p < K; p++) for (const s of [1, 2, 3, 5, 8]) if (p + s < K && at[p + s].t - at[p].t < 12) { const d = pair(p, p + s); if (d) E.push(d); }
  if (E.length < 3) return out;
  for (const k of ['rg', 'bg']) {
    const x = zero(), a = zero(), b = zero();
    for (let it = 0; it < 300; it++) {
      a.fill(0); b.fill(0); for (const q of E) { const e = q[k] - (x[q.r] - x[q.p]), g = 1 / (q.wide + 0.05) / Math.max(0.02, Math.abs(e)); a[q.r] += g * (x[q.p] + q[k]); b[q.r] += g; a[q.p] += g * (x[q.r] - q[k]); b[q.p] += g; }
      for (let i = 0; i < K; i++) if (b[i]) x[i] = 0.5 * (x[i] + a[i] / b[i]);
    }
    out[k] = ride(at.map(q => q.t), Array.from(x, (v, i) => (b[i] ? 3 * v : NaN)), { from: 0.06, full: 0.18, follow: 0.9, most: 1.5 }).map(v => v / 3);   // (a colour change shows at a third of a brightness change)
  }
  return out;
}

// ── the track: small masks that agree over time ──
const place = (m, w, h, C) => {   // where a mask's weight sits, world coordinates; a: how much there is
  let a = 0, x = 0, y = 0; for (let i = 0; i < m.length; i++) { const v = m[i] * m[i]; a += v; x += v * (i % w); y += v * (i / w | 0); } if (!(a > 0)) return { a: 0, x: 0, y: 0 };
  const X = (x / a + 0.5 - w / 2) / h, Y = (y / a + 0.5) / h - 0.5; return { a: a / m.length, x: C[0] * X - C[1] * Y + C[2], y: C[1] * X + C[0] * Y + C[3] };
};
// mask P (seen with camera Cp) as it lies in a frame seen with camera C, once it has moved by (dx, dy) in the world
function carry(P, w, h, Cp, C, dx, dy, out, gain = 1, add = false) {
  const I = invert(Cp), ox = C[2] - dx, oy = C[3] - dy;
  const far = 0.15 * h;
  // frame pixel → world → P's frame, as one map: q = a·X − b·Y + e, …
  const a = I[0] * C[0] - I[1] * C[1], b = I[1] * C[0] + I[0] * C[1], e = I[0] * ox - I[1] * oy + I[2], f = I[1] * ox + I[0] * oy + I[3];
  for (let y = 0, i = 0; y < h; y++) {
    const Y = (y + 0.5) / h - 0.5;
    for (let x = 0; x < w; x++, i++) {
      const X = (x + 0.5 - w / 2) / h, u1 = (a * X - b * Y + e) * h + w / 2 - 0.5, v1 = (b * X + a * Y + f + 0.5) * h - 0.5;
      // (just outside its frame it goes on as at the edge: a spider cut off by the frame doesn't end there)
      let q = 0; if (u1 > -far && v1 > -far && u1 < w - 1 + far && v1 < h - 1 + far) { const u = clamp(u1, 0, w - 1), v = clamp(v1, 0, h - 1); const i0 = Math.floor(u), j0 = Math.floor(v), s = u - i0, t = v - j0, g = (p, r) => (p < 0 || r < 0 || p >= w || r >= h ? 0 : P[r * w + p]); q = (g(i0, j0) * (1 - s) + g(i0 + 1, j0) * s) * (1 - t) + (g(i0, j0 + 1) * (1 - s) + g(i0 + 1, j0 + 1) * s) * t; }
      out[i] = (add ? out[i] : 0) + gain * q;
    }
  }
}
// How far the subject itself moved from A to B (world): the way that makes the two masks overlap best
function moved(A, B, w, h) {
  if (!A.p.a || !B.p.a) return [0, 0];
  const d = [B.p.x - A.p.x, B.p.y - A.p.y], T = new Float32Array(w * h); let best = [0, 0], top = -1;
  for (const k of [0, 0.5, 1]) { carry(A.m, w, h, A.C, B.C, k * d[0], k * d[1], T); let s = 0; for (let i = 0; i < T.length; i++) s += Math.min(T[i], B.m[i]); if (s > top * (k ? 1.03 : 1)) { top = s; best = [k * d[0], k * d[1]]; } }
  return best;
}
// The network misses the spider now and then though it's plainly there (a blurred moment, an odd pose), several looks running
// sometimes, and its light would blink. So a look that saw next to nothing is checked against the ones next to it: is that
// same patch of spider in this picture too? (The best match of its pattern near where it should be; brightness doesn't
// matter.) If it is, the mask comes across with it; if it isn't, the spider was hidden or gone, and the look stands.
// How alike the patches have to be (correlation): a big one can't match by chance, a tiny one easily matches a bit of bark.
const same = size => 0.55 + 0.2 * clamp(1 - (size - 100) / 500, 0, 1), REACH = 6;   // REACH: seconds a mask may come from
function findPatch(P, m, Cp, Q, Cq, w, h, near = null) {   // look P with mask m, in look Q: { r, x, y } (r: correlation, x y: how far it moved, pixels) or null
  const I = invert(Cq), a = I[0] * Cp[0] - I[1] * Cp[1], b = I[1] * Cp[0] + I[0] * Cp[1], e = I[0] * Cp[2] - I[1] * Cp[3] + I[2], f = I[1] * Cp[2] + I[0] * Cp[3] + I[3];
  const soft = blur(m, w, h, 1), px = []; for (let i = 0; i < soft.length; i++) if (soft[i] > 0.12) px.push(i); if (px.length < 25) return null;
  const step = Math.max(1, Math.floor(px.length / 500)), X = [], Y = [], V = [];
  for (let k = step >> 1; k < px.length; k += step) { const i = px[k], x = ((i % w) + 0.5 - w / 2) / h, y = ((i / w | 0) + 0.5) / h - 0.5; X.push(Math.round((a * x - b * y + e) * h + w / 2 - 0.5)); Y.push(Math.round((b * x + a * y + f + 0.5) * h - 0.5)); V.push(P.L[i]); }
  const n = V.length, reach = near ? 3 : Math.max(4, Math.round(0.12 * h)), [x0, y0] = near || [0, 0]; let top = null;
  const at = (dx, dy) => {
    let u = 0, s = 0, t = 0, p = 0, q = 0, c = 0;
    for (let k = 0; k < n; k++) { const x = X[k] + dx, y = Y[k] + dy; if (x < 0 || y < 0 || x >= w || y >= h) continue; const v = V[k], z = Q.L[y * w + x]; u++; s += v; t += z; p += v * v; q += z * z; c += v * z; }
    if (u < 0.5 * n) return -1; const a = p - s * s / u, b = q - t * t / u; return a > 1e-6 * u && b > 1e-6 * u ? (c - s * t / u) / Math.sqrt(a * b) : -1;
  };
  for (let dy = -reach; dy <= reach; dy += 2) for (let dx = -reach; dx <= reach; dx += 2) { const r = at(x0 + dx, y0 + dy) - 0.004 * Math.hypot(dx, dy); if (!top || r > top.s) top = { s: r, x: x0 + dx, y: y0 + dy }; }
  const { x, y } = top; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const r = at(x + dx, y + dy) - 0.004 * Math.hypot(x + dx - x0, y + dy - y0); if (r > top.s) top = { s: r, x: x + dx, y: y + dy }; }
  top.r = at(top.x, top.y); top.need = same(px.length); return top;
}
// What another look (P, its mask m, at C1) says about look Q (at C2), once lined up by the patch found (f): mask, and how much each
// spot looks the same there (0…1): a leg that has moved on, or has just arrived, says nothing.
function testimony(P, m, C1, Q, C2, f, w, h) {
  const n = w * h, d = [(C2[0] * f.x - C2[1] * f.y) / h, (C2[1] * f.x + C2[0] * f.y) / h], over = p => { const o = new Float32Array(n); carry(p, w, h, C1, C2, d[0], d[1], o); return o; }, mask = over(m), L = over(P.L), A = over(P.A), B = over(P.B), dl = [];
  for (let i = 0; i < n; i++) if (mask[i] > 0.5) dl.push(Q.L[i] - L[i]); if (dl.length < 12) return null;
  const off = quant(dl, 0.5), miss = blur(Float32Array.from({ length: n }, (_, i) => Math.abs(Q.L[i] - L[i] - off) + 2 * Math.hypot(Q.A[i] - A[i], Q.B[i] - B[i])), w, h, 1), u = []; for (let i = 0; i < n; i++) if (mask[i] > 0.5) u.push(miss[i]); const usual = quant(u, 0.5);
  // (misfit: 0.03–0.08 where it kept still, over 0.1 where it had turned and only something like it was found)
  return { mask, trust: 1 - smooth(0.08, 0.12, usual), same: miss.map(v => 1 - smooth(1.5 * usual + 0.01, 2.4 * usual + 0.03, v)) };
}
// All looks within VOTE s of each other vote on every spot of the spider, each with what it saw where it looks the same. The
// network is right most of the time, wrong differently each time (a slab of blurred bark between the legs, half the spider),
// so the vote is nearly always right. Looks that saw next to nothing abstain; ones where it had turned or jumped aren't asked.
const VOTE = 3, VOTERS = 8;
// pause: awaited after every look, so a page can keep drawing (it takes a second or so).
export async function vote(G, M, at, pause = null) {
  const { w, h } = G[0], n = w * h, K = G.length, few = 0.0012 * n, area = M.map(m => m.reduce((a, v) => a + v, 0)), win = at.map((q, k) => at.map((_, j) => j).filter(j => Math.abs(at[j].t - q.t) <= VOTE).sort((a, b) => Math.abs(at[a].t - q.t) - Math.abs(at[b].t - q.t)));
  const ok = M.map((_, k) => area[k] >= Math.max(few, 0.3 * (quant(win[k].map(j => area[j]).filter(a => a >= few), 0.5) || 0)));
  // how it moved from each look to the next, then between any two: added up, and searched for again close by
  const step = []; for (let k = 0; k < K - 1; k++) { if (pause) await pause(); step.push(hop(k)); }
  function hop(k) { if (ok[k]) { const f = findPatch(G[k], M[k], at[k].C, G[k + 1], at[k + 1].C, w, h); if (f && f.r >= f.need) return [f.x, f.y]; } if (ok[k + 1]) { const f = findPatch(G[k + 1], M[k + 1], at[k + 1].C, G[k], at[k].C, w, h); if (f && f.r >= f.need) return [-f.x, -f.y]; } return null; }
  const way = (j, k) => { let x = 0, y = 0; for (let i = Math.min(j, k); i < Math.max(j, k); i++) { if (!step[i]) return null; x += step[i][0]; y += step[i][1]; } return j < k ? [x, y] : [-x, -y]; };
  const out = []; for (let k = 0; k < K; k++) { if (pause) await pause(); out.push(count(M[k], k)); } return out;
  function count(m, k) {
    const yes = new Float32Array(n), all = new Float32Array(n); let voters = 0, trust = 0;
    for (const j of win[k]) {
      if (j === k || !ok[j]) continue; if (voters >= VOTERS) break;
      const f = findPatch(G[j], M[j], at[j].C, G[k], at[k].C, w, h, way(j, k)); if (!f || f.r < f.need) continue; const t = testimony(G[j], M[j], at[j].C, G[k], at[k].C, f, w, h); if (!t || t.trust < 0.1) continue;
      const g = t.trust * clamp((f.r - f.need) / (1 - f.need) + 0.4, 0, 1); voters++; trust += g; for (let i = 0; i < n; i++) { const q = g * t.same[i]; yes[i] += q * t.mask[i]; all[i] += q; }
    }
    if (trust < (ok[k] ? 1 : 0.4)) return m;   // too few to overrule what it saw itself
    const own = ok[k] ? 1 : 0; return m.map((v, i) => { const a = all[i] + own; return a > 0.3 ? smooth(0.3, 0.6, (yes[i] + own * v) / a) : v * own; });
  }
}
// sure: looks known to be right (a tap)
export function remember(G, M, at, { sure = [], log = null } = {}) {
  const { w, h } = G[0], n = w * h, few = 0.0012 * n, out = M.slice(), K = G.length, sum = m => { let a = 0; for (const v of m) a += v; return a; }, area = M.map(sum), tmp = new Float32Array(n);
  const LQ = M.map((m, k) => ({ m, C: at[k].C, p: place(m, w, h, at[k].C) })), alike = (p, q) => { if (area[p] < few || area[q] < few || Math.abs(at[q].t - at[p].t) > 2.5) return 0; const d = moved(LQ[p], LQ[q], w, h); if (Math.hypot(...d) > Math.max(0.1, 0.6 * Math.sqrt(area[p]) / h)) return 0;   // (that far off it may be something else of the same size)
    carry(LQ[p].m, w, h, LQ[p].C, LQ[q].C, ...d, tmp); let i0 = 0, u = 0; for (let i = 0; i < n; i++) { i0 += Math.min(tmp[i], M[q][i]); u += Math.max(tmp[i], M[q][i]); } return u ? i0 / u : 0; };
  // sure of it: much the same shape as in the look before or after
  const next = Array.from({ length: K - 1 }, (_, k) => alike(k, k + 1)), good = M.map((_, k) => Math.max(next[k - 1] || 0, next[k] || 0) > 0.5); for (const k of sure) if (area[k] >= few) good[k] = true; if (!good.some(Boolean)) return out;
  const mend = (k, froms) => {
    let best = null; for (const p of froms) { if (p == null || Math.abs(at[p].t - at[k].t) > REACH) continue; const f = findPatch(G[p], out[p], at[p].C, G[k], at[k].C, w, h); if (f && (!best || f.r - f.need > best.f.r - best.f.need)) best = { p, f }; }
    if (log) log.push([k, best && best.p, best && +best.f.r.toFixed(2)]); if (!best || best.f.r < best.f.need || area[k] > 0.35 * sum(out[best.p])) return false;   // (one that saw a fair amount stands: it may just have turned)
    const t = testimony(G[best.p], out[best.p], at[best.p].C, G[k], at[k].C, best.f, w, h); if (!t || t.trust < 0.1) return false; tmp.set(t.mask.map((v, i) => v * t.same[i]));
    const from = sum(tmp), near = blur(tmp, w, h, 0.02 * h), m = new Float32Array(n); if (from < few) return false;
    // what the network did see near it stays, what it saw elsewhere goes
    for (let i = 0; i < n; i++) m[i] = Math.max(tmp[i], M[k][i] * smooth(0.05, 0.3, near[i])); out[k] = m; return true;
  };
  // outwards from the sure ones: each mended look can mend the next
  const done = good.slice(); for (let round = 0; round < K; round++) {
    let any = false; const todo = []; for (let k = 0; k < K; k++) if (!done[k] && ((k && done[k - 1]) || (k < K - 1 && done[k + 1]))) todo.push(k); if (!todo.length) break;
    const tried = todo.filter(k => mend(k, [k && done[k - 1] ? k - 1 : null, k < K - 1 && done[k + 1] ? k + 1 : null])); for (const k of tried) { done[k] = true; any = true; } if (!any) break;
  }
  return out;
}
// looks: [{ t, C, m }] in time order, masks w × h (0…1). Returns { w, h, t, C, m: Uint8Array per look, d: movement to the next }
export function buildTrack(looks, w, h) {
  const K = looks.map(q => ({ ...q, p: place(q.m, w, h, q.C) })), n = K.length, a = new Float32Array(w * h), b = new Float32Array(w * h);
  // one look that sees more, or less, than the ones either side is outvoted; then a little averaging
  const out = K.map((q, k) => {
    const P = K[k - 1], N = K[k + 1], near = x => x && Math.abs(x.t - q.t) < 1.6; if (!near(P) || !near(N)) return q.m;
    carry(P.m, w, h, P.C, q.C, ...moved(P, q, w, h), a); const g = moved(q, N, w, h); carry(N.m, w, h, N.C, q.C, -g[0], -g[1], b);
    if (q.p.a && [a, b].some(o => { let i0 = 0, u = 0; for (let i = 0; i < o.length; i++) { i0 += Math.min(o[i], q.m[i]); u += Math.max(o[i], q.m[i]); } return i0 < 0.55 * u; })) return q.m;   // (it's turning: the others are no guide to its outline)
    if (!q.p.a) carry(P.m, w, h, P.C, q.C, ...moved(P, N, w, h).map(v => v / 2), a);
    return q.m.map((v, i) => { const x = a[i], y = b[i], md = Math.max(Math.min(v, x), Math.min(Math.max(v, x), y)); return 0.6 * md + 0.2 * v + 0.1 * (x + y); });
  });
  const firm = out.map(m => m.map(v => smooth(0.15, 0.65, v))), F = K.map((q, k) => ({ t: q.t, C: q.C, m: firm[k], p: place(firm[k], w, h, q.C) }));
  return { w, h, t: F.map(q => q.t), C: F.map(q => Array.from(q.C)), m: F.map(q => Uint8Array.from(q.m, v => Math.round(255 * v))), d: F.map((q, k) => (k < n - 1 ? moved(q, F[k + 1], w, h) : [0, 0])) };
}
// Stepping stones: between two looks the spider is taken to move in a straight line; a walk or a jump isn't one. mids: [{ t, C,
// g: grid }], frames between looks, without a mask. Each is searched for the spider as the looks either side saw it (no
// network needed: a few ms). Where it's elsewhere than the line said, that look's mask goes there: [{ t, C, m (0…1), off: how far from the line, grid cells }] to add.
// G, at: the looks' grids and [{ t, C }], M: their masks (0…1). Every value is for looks in time order.
export const steppingStones = (track, G, M, at, mids) => mids.map(q => stoneAt(track, G, M, at, q)).filter(q => q && q.off > 1.2);
// One of them, however far it's off; null where the spider can't be made out
export function stoneAt(track, G, M, at, q) {
  const { w, h } = track, tmp = new Float32Array(w * h); let k = 0; while (k < track.t.length - 1 && track.t[k + 1] <= q.t) k++; if (k >= track.t.length - 1) return null;
  let best = null;
  // where the line puts it, and where it is: as seen from the looks before and after
  let a = -1, b = -1; at.forEach((x, j) => { if (x.t <= q.t) a = j; else if (b < 0) b = j; });
  for (const j of [a, b]) {
    if (j < 0 || Math.abs(at[j].t - q.t) > 2) continue; const f = findPatch(G[j], M[j], at[j].C, q.g, q.C, w, h); if (!f || f.r < Math.max(0.65, f.need)) continue;
    if (!best || f.r > best.f.r) best = { j, f };
  }
  if (!best) return null;
  const { j, f } = best, C = q.C, d = [(C[0] * f.x - C[1] * f.y) / h, (C[1] * f.x + C[0] * f.y) / h]; carry(M[j], w, h, at[j].C, C, d[0], d[1], tmp);
  const now = place(tmp, w, h, C), m1 = Float32Array.from(maskAt(track, q.t, C), v => v / 255), line = place(m1, w, h, C);
  return now.a > 0 ? { t: q.t, C, m: tmp, off: line.a ? Math.hypot(now.x - line.x, now.y - line.y) * h : 9 } : null;
}
// All the stones a clip needs. looks: [{ i: frame, t, C, m (0…1), seen: is the spider in it }], G: their grids; times: every
// frame's; cam(i) → its camera; read([frames]) → Promise of Map(frame → grid). Half way between looks first; where the spider is
// far off the line there (the phone jerked, the spider jumped), or can't be made out, every frame of that gap (30 a second): a
// jerk takes one or two, and shaking goes there and back. most: how many of those at most, worst first. Resolves [{ i, m }].
export async function walk(looks, G, { w, h, times, cam, read, pause = async () => {}, most = 240 }) {
  const M = looks.map(q => q.m), stones = [], fine = new Map(), tried = new Set(looks.map(q => q.i)); let todo = [];
  const all = (a, b) => { const n = Math.min(b - a, Math.max(1, Math.round((times[b] - times[a]) * 30))); return Array.from({ length: n - 1 }, (_, j) => Math.round(a + (b - a) * (j + 1) / n)); };
  looks.forEach((p, k) => {
    const q = looks[k + 1], dt = q ? q.t - p.t : 9; if (dt > 2.5 || !(p.seen || q.seen)) return;
    todo.push(...(dt < 0.24 ? all(p.i, q.i) : (dt > 0.9 ? [1 / 3, 2 / 3] : [1 / 2]).map(u => Math.round(p.i + (q.i - p.i) * u))));   // (looks this close: something was moving fast)
  });
  for (let round = 0; round < 2; round++) {
    todo = [...new Set(todo)].filter(i => !tried.has(i)).sort((a, b) => a - b); if (!todo.length) break;
    const got = await read(todo), line = buildTrack([...looks, ...stones].sort((p, q) => p.t - q.t), w, h), more = []; todo.forEach(i => tried.add(i)); const known = [...tried].sort((a, b) => a - b);
    for (const i of todo) {
      const g = got.get(i); if (!g) continue; const q = stoneAt(line, G, M, looks, { t: times[i], C: cam(i), g }); await pause();
      if (q && q.off > 1.2) stones.push({ i, ...q }); else if (q) fine.set(i, q); if (q && q.off < 2) continue;
      const k = known.indexOf(i); more.push([q ? q.off : 2, [...all(known[k - 1] ?? i, i), ...all(i, known[k + 1] ?? i)]]);
    }
    todo = []; for (const [, L] of more.sort((a, b) => b[0] - a[0])) if (todo.length + L.length <= most) todo.push(...L);
  }
  // a stone bends the line on both sides of it: what was right there before is held in place
  const known = [...tried].sort((a, b) => a - b), bent = new Set(stones.map(q => q.i)); known.forEach((i, k) => { if (fine.has(i) && (bent.has(known[k - 1]) || bent.has(known[k + 1]))) stones.push({ i, ...fine.get(i) }); });
  return stones.sort((a, b) => a.i - b.i);
}
// The mask at time t, in the frame seen with camera C: Uint8Array w × h
const TMP = {};
export function maskAt(track, t, C, out = null) {
  const { w, h } = track, n = track.t.length, key = w * h, f = TMP[key] || (TMP[key] = new Float32Array(w * h)); out = out || new Uint8Array(w * h);
  if (!n) return out.fill(0);
  let k = 0; while (k < n - 1 && track.t[k + 1] <= t) k++;
  const u = k < n - 1 ? clamp((t - track.t[k]) / (track.t[k + 1] - track.t[k]), 0, 1) : 0, [dx, dy] = track.d[k];
  carry(track.m[k], w, h, track.C[k], C, u * dx, u * dy, f, 1 - u);
  if (u > 0) carry(track.m[k + 1], w, h, track.C[k + 1], C, (u - 1) * dx, (u - 1) * dy, f, u, true);
  for (let i = 0; i < f.length; i++) out[i] = f[i] + 0.5; return out;
}

// ───────────── which frames to look at ─────────────
// Evenly through the kept parts, their first and last moments included, on a key frame where one is close by (those decode
// on their own). segs: [{ start, end }], times: every frame's, keys: the key frames' (seconds). → frame numbers, in order
// Two a second up to 16 s, then one more for every 2 s: 54 looks for a minute, 144 for four.
export const lookGap = total => (total <= 16 ? 0.5 : total / (32 + (total - 16) / 2));
export function looksFor(segs, times, keys) {
  const gap = lookGap(segs.reduce((a, s) => a + s.end - s.start, 0)), out = new Set();
  const near = t => { let a = 0, b = times.length - 1; while (a < b) { const c = (a + b) >> 1; if (times[c] < t) a = c + 1; else b = c; } return a && t - times[a - 1] < times[a] - t ? a - 1 : a; };
  for (const s of segs) {
    const n = Math.max(1, Math.round((s.end - s.start) / gap));
    for (let j = 0; j <= n; j++) {
      let t = s.start + (s.end - s.start) * j / n; const k = keys.reduce((b, x) => (x >= s.start - 1e-4 && x <= s.end && Math.abs(x - t) < Math.abs(b - t) ? x : b), Infinity);
      if (Math.abs(k - t) < (gap > 0.7 ? 0.5 : 0.3) * Math.min(gap, 2)) t = k;
      out.add(Math.min(near(t), times.length - 1));
    }
  }
  return [...out].sort((a, b) => a - b);
}
// Where the spider moved too far between two looks to be carried across the gap: frames half way, worst gaps first.
export function looksBetween(T, frames, times, most = 8, least = 0.22) {
  const out = [], n = T.m.length, tmp = new Float32Array(T.w * T.h);
  for (let k = 0; k < n - 1; k++) {
    const dt = T.t[k + 1] - T.t[k]; if (dt < least || dt > 4) continue;
    carry(T.m[k], T.w, T.h, T.C[k], T.C[k + 1], T.d[k][0], T.d[k][1], tmp); let both = 0, any = 0;
    for (let i = 0; i < tmp.length; i++) { both += Math.min(tmp[i], T.m[k + 1][i]); any += Math.max(tmp[i], T.m[k + 1][i]); }
    if (any < 255 * 0.0008 * tmp.length) continue;   // no spider either side
    const size = Math.sqrt(any / 255) / T.h, bad = Math.hypot(...T.d[k]) / Math.max(0.02, size) + 1.2 * (1 - both / any); if (bad < 0.75) continue;
    const t = (T.t[k] + T.t[k + 1]) / 2; let i = frames[k]; while (i < frames[k + 1] && times[i] < t) i++; if (i > frames[k] && i < frames[k + 1]) out.push([bad * Math.sqrt(dt), i]);
  }
  return out.sort((a, b) => b[0] - a[0]).slice(0, most).map(q => q[1]).sort((a, b) => a - b);
}

// ───────────── running the network ─────────────
// find(px, w, h) → Promise of its mask (Uint8Array); several at once go to different threads. close() frees everything (it
// uses ~150 MB a thread while it's running). Rejects where the browser can't run it.
let files = null;
const file = name => fetch(new URL(name, import.meta.url)).then(r => { if (!r.ok) throw new Error(`couldn't load ${name} (${r.status})`); return r.arrayBuffer(); });
export async function finder(threads = 1) {
  files = files || Promise.all([file('./subject.wasm'), file('./subject.bin')]); let got; try { got = await files; } catch (e) { files = null; throw e; }
  const line = [], all = new Set(); let id = 0, dead = null;
  const next = W => { if (!W.ok || W.job) return; const j = line.shift(); if (!j) return; W.job = j; W.w.postMessage({ type: 'find', id: j.id, w: j.w, h: j.h, px: j.px }); };
  const close = why => { dead = dead || new Error(why); for (const W of all) { W.w.terminate(); if (W.job) W.job.no(dead); } all.clear(); for (const j of line.splice(0)) j.no(dead); };
  // a thread that stops (out of memory, say) hands its picture to another; when none are left, everything waiting fails
  const lose = (W, why) => { if (!all.delete(W)) return; W.w.terminate(); if (W.job) line.unshift(W.job); if ([...all].some(q => q.ok)) all.forEach(next); else if (!all.size) close(why); };
  const start = () => new Promise((yes, no) => {
    const W = { w: new Worker(new URL('./subject-worker.js', import.meta.url)), job: null, ok: false }; all.add(W);
    W.w.onerror = e => { const why = e.message || 'the thread stopped'; no(new Error(why)); lose(W, why); };
    W.w.onmessage = ({ data: m }) => {
      if (m.type === 'ready') { W.ok = true; yes(); return next(W); }
      if (m.type === 'found' && W.job) { const j = W.job; W.job = null; j.yes(m.mask); return next(W); }
      no(new Error(m.why)); if (W.job && W.job.again) { const j = W.job; W.job = null; j.no(new Error(m.why)); return next(W); }
      if (W.job) W.job.again = true; lose(W, m.why);
    };
    W.w.postMessage({ type: 'init', wasm: got[0], model: got[1] });
  });
  const first = start(); for (let i = 1; i < threads; i++) start().catch(() => {});   // (one is enough)
  try { await first; } catch (e) { if (![...all].some(W => W.ok)) { close(e.message); throw e; } }
  return {
    find: (px, w, h) => new Promise((yes, no) => { if (dead) return no(dead); line.push({ id: ++id, px, w, h, yes, no }); all.forEach(next); }),
    close: () => close('stopped'), get waiting() { return line.length + [...all].filter(W => W.job).length; },
  };
}
