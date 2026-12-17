// The stack score's measures on pictures with known answers (js/stackscore.js). Run: node test/stackscore.test.mjs
import assert from 'node:assert/strict';
import { blur, measureStill, noiseProfile, NOISE_GAIN, blurFromKappa, shakeOf, scoreStack, rankOf, gradeOf, lumaOf, MEASURES } from '../js/stackscore.js';

const W = 640, H = 400, n = W * H;
let seed = 5; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const gaussNoise = () => (rnd() + rnd() + rnd() + rnd() - 2) * Math.sqrt(3);   // σ 1
function gauss(src, s) {   // a true Gaussian (the measure's own blur is a box approximation)
  const r = Math.ceil(3 * s), k = []; let z = 0; for (let i = -r; i <= r; i++) { const v = Math.exp(-i * i / (2 * s * s)); k.push(v); z += v; }
  const a = new Float32Array(n), b = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let c = 0; for (let i = -r; i <= r; i++) c += k[i + r] * src[y * W + Math.min(W - 1, Math.max(0, x + i))]; a[y * W + x] = c / z; }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let c = 0; for (let i = -r; i <= r; i++) c += k[i + r] * a[Math.min(H - 1, Math.max(0, y + i)) * W + x]; b[y * W + x] = c / z; }
  return b;
}
// natural-looking detail: equal energy per octave (1/f), finest at ~0.7 px (a phone frame at its sharpest)
function texture() {
  const out = new Float32Array(n);
  for (let o = 0; o < 7; o++) {
    const g = new Float32Array(n); for (let i = 0; i < n; i++) g[i] = rnd() - 0.5;
    const b = gauss(g, Math.max(0.7, 0.6 * 2 ** o)); let sd = 0; for (const v of b) sd += v * v; sd = Math.sqrt(sd / n);
    for (let i = 0; i < n; i++) out[i] += b[i] / sd * 0.02;
  }
  let lo = Infinity, hi = -Infinity; for (const v of out) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return out.map(v => 0.15 + 0.7 * (v - lo) / (hi - lo));
}
const T = texture(), noMx = new Uint8Array(n);
const q8 = (Y, s) => Y.map(v => Math.round(Math.min(1, Math.max(0, v + s * gaussNoise())) * 255) / 255);

// white noise through the three bands gives the gains the code assumes
{
  const g = new Float32Array(n); for (let i = 0; i < n; i++) g[i] = 0.01 * gaussNoise();
  const s1 = blur(g, W, H, 1.2), s4 = blur(g, W, H, 4), s12 = blur(g, W, H, 12); let f = 0, m = 0, c = 0;
  for (let i = 0; i < n; i++) { f += (g[i] - s1[i]) ** 2; m += (s1[i] - s4[i]) ** 2; c += (s4[i] - s12[i]) ** 2; }
  const got = [f, m, c].map(x => Math.sqrt(x / n) / 0.01);
  got.forEach((x, k) => assert(Math.abs(x - NOISE_GAIN[k]) < 0.05 * NOISE_GAIN[k] + 0.005, `band gain ${k}: ${x} vs ${NOISE_GAIN[k]}`));
}
// grain estimate: right where there's smooth background (as in nearly every macro shot), on the safe side (never
// under, at most ~2.2×) on a picture that's fine texture edge to edge, and it follows brightness
{
  const flat = new Float32Array(n); for (let i = 0; i < n; i++) flat[i] = (i % W) < W / 2 ? 0.35 + 0.1 * Math.sin(i / W / 40) : T[i];
  for (const s of [0.003, 0.008]) {
    const truth = Math.hypot(s, 1 / 255 / Math.sqrt(12));
    const est = noiseProfile(q8(flat, s), W, H)(0.38), tx = noiseProfile(q8(T, s), W, H)(0.5);
    assert(Math.abs(est - truth) < 0.15 * truth, `grain ${s} with background → ${est}`);
    assert(tx > 0.9 * truth && tx < 2.3 * truth, `grain ${s} on texture only → ${tx}`);
  }
}
{
  const ramp = new Float32Array(n); for (let i = 0; i < n; i++) { const b = (i % W) / W; ramp[i] = Math.min(1, Math.max(0, b + (0.02 * (1 - b) + 0.002) * gaussNoise())); }
  const p = noiseProfile(ramp, W, H);
  assert(p(0.1) > 2 * p(0.85), `grain stronger in the darks: ${p(0.1)} vs ${p(0.85)}`);
}
// sharpness: the blur estimate rises with real blur and isn't fooled by grain; heavy blur = no fine detail at all
{
  let prev = -1;
  for (const s of [0, 0.5, 0.75, 1, 1.5]) {
    const Yb = q8(s ? gauss(T, s) : T, 0.003), m = measureStill(Yb, Yb, noMx, W, H, 1), eff = Math.hypot(0.7, s);
    assert(m.blurPx > prev, `blur rises: ${s} → ${m.blurPx}`); prev = m.blurPx;
    // read to ±0.2 px up to ~1.2 px; beyond that this low-contrast texture's finest detail sinks into the grain
    if (eff < 1.3) assert(Math.abs(m.blurPx - eff) < 0.2, `blur ${eff.toFixed(2)} px read as ${m.blurPx.toFixed(2)}`);
    else assert(m.blurPx >= 1.4, `blur ${eff.toFixed(2)} px read as ${m.blurPx.toFixed(2)}`);
  }
  const Ys = q8(gauss(T, 3), 0.003), soft = measureStill(Ys, Ys, noMx, W, H, 1);
  assert(soft.blurPx >= 1.8 && soft.coverage < 0.05, 'well out of focus: nothing sharp');
  const Yg = q8(gauss(T, 3), 0.012), grainy = measureStill(Yg, Yg, noMx, W, H, 1);
  assert(grainy.blurPx >= 1.8 && grainy.coverage < 0.05, `grain on a blurred picture isn't detail (${grainy.blurPx}, ${grainy.coverage})`);
  assert.equal(blurFromKappa(5), 0.4); assert.equal(blurFromKappa(0), 2.2);
  // a still shown bigger than it is: its blur scales up
  const Yt = q8(T, 0.003);
  assert(Math.abs(measureStill(Yt, Yt, noMx, W, H, 2).blurPx - 2 * measureStill(Yt, Yt, noMx, W, H, 1).blurPx) < 0.02);
}
// a spider (textured ellipse) with legs on a smooth background; the single frame has its right half out of focus
const scene = new Float32Array(n);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; scene[i] = ((x - 320) / 190) ** 2 + ((y - 200) / 110) ** 2 < 1 ? 0.15 + 0.8 * T[i] : 0.35; }
const leg = (img, oy) => { for (let k = 0; k < 220; k++) { const x = Math.round(60 + k * 0.9), y = Math.round(40 + oy + k * 0.45); for (let d = -3; d <= 3; d++) for (let e = -3; e <= 3; e++) img[(y + d) * W + x + e] = 0.06; } };
const sharp = scene.slice(); leg(sharp, 0);
// defocus blurs light, not the encoded picture: blur in linear light
const toLin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4, toEnc = l => l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
const half = gauss(sharp.map(toLin), 4).map(toEnc), single = sharp.map((v, i) => (i % W) > 320 ? half[i] : v);
const ghost = sharp.slice(); leg(ghost, 22);
{
  const S = q8(sharp, 0.003), C = q8(single, 0.003);
  const good = measureStill(S, C, noMx, W, H, 1), none = measureStill(C, C, noMx, W, H, 1), gh = measureStill(q8(ghost, 0.003), C, noMx, W, H, 1);
  assert(good.coverage > 0.6 && none.coverage < 0.6 * good.coverage, `in focus: stack ${good.coverage} vs single ${none.coverage}`);
  assert(good.boost > 1.6 && good.boost < 2.6, `stack boost ×${good.boost} (about ×2: half the spider was soft)`);
  assert(Math.abs(none.boost - 1) < 1e-9, 'a "stack" that is the single frame: boost ×1');
  assert(good.mismatch < 0.004 && gh.mismatch > 0.015, `clean merge: clean ${good.mismatch}, ghost leg ${gh.mismatch}`);
  assert(none.mismatch < 1e-6);
  // exposure: a brighter copy blows the bright hairs
  const brightRGBA = new Uint8ClampedArray(n * 4); for (let i = 0; i < n; i++) { const v = Math.min(255, Math.round(S[i] * 255 * 1.9)); brightRGBA.set([v, v, v, 255], 4 * i); }
  const { Y: yb, mx } = lumaOf(brightRGBA, W, H), br = measureStill(yb, C, mx, W, H, 1);
  assert(br.blown > 0.1 && good.blown === 0, `blown: bright ${br.blown}`);
  // the points: sharper / deeper / cleaner / brighter-but-blown in the right direction
  const sc = r => scoreStack({ ...r, jitter: 1, lined: 15, offered: 15, frames: 15 });
  const pg = sc(good), pn = sc(none), pgh = sc(gh), pb = sc(br);
  const pts = (s, id) => s.parts.find(p => p.id === id).pts;
  assert(pg.total > pn.total && pg.total > pgh.total && pg.total > pb.total, `totals ${pg.total} ${pn.total} ${pgh.total} ${pb.total}`);
  assert(pts(pg, 'boost') > pts(pn, 'boost') + 50 && pts(pg, 'focus') > pts(pn, 'focus') + 50);
  assert(pts(pgh, 'clean') < pts(pg, 'clean') - 40, 'ghost loses clean-merge points');
  assert(pts(pb, 'light') < pts(pg, 'light') - 40, 'blown loses exposure points');
  assert.equal(pg.parts.reduce((s, p) => s + p.pts, 0), pg.total);
  assert.equal(MEASURES.reduce((s, m) => s + m.max, 0), 1000);
}
// shake: a smooth drift isn't shake, jitter is
{
  const t = [...Array(15).keys()].map(k => (k - 7) / 30);
  assert(shakeOf(t.map(x => [x, 40 * x + 30 * x * x, -20 * x, 1])) < 1e-6, 'a smooth drift is not shake');
  const j = shakeOf(t.map((x, k) => [x, 40 * x + (k % 2 ? 3 : -3), 0, 1]));
  assert(j > 2.5 && j < 3.5, `±3 px jitter reads ${j}`);
  assert.equal(shakeOf([]), 0);
  const s1 = scoreStack({ coverage: 0.6, boost: 2, blurPx: 1, mismatch: 0.02, blown: 0, crushed: 0, midY: 0.45, jitter: 1, lined: 10 });
  const s2 = scoreStack({ coverage: 0.6, boost: 2, blurPx: 1, mismatch: 0.02, blown: 0, crushed: 0, midY: 0.45, jitter: 9, lined: 10 });
  assert(s2.parts.find(p => p.id === 'steady').pts < s1.parts.find(p => p.id === 'steady').pts - 50);
}
// grades and ranks
assert.equal(gradeOf(950)[1], 'S'); assert.equal(gradeOf(800)[1], 'A'); assert.equal(gradeOf(10)[1], 'D');
assert.deepEqual(rankOf(700, [900, 650, 700, 500]), { rank: 2, of: 5, top: 40 });
assert.deepEqual(rankOf(950, []), { rank: 1, of: 1, top: 100 });
assert.equal(scoreStack({ empty: true }), null);
console.log('stack score: all assertions passed');
