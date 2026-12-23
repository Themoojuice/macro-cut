// Even out brightness (js/expo.js) and its measurement (js/band.js exposureStep), on a made-up scene whose exposure is
// known: a camera with a highlight shoulder, someone riding the exposure ±2 stops, noise, a lens that darkens the edges.
// usage: node test/expo.test.mjs   (about 20 s)
import { BINS, EV_N, NQ, PER_STOP, blownSecs, exposureSwing, fitExposure, fromHdr, responseCurve, shiftTable, usualLevel } from '../js/expo.js';
import { BandProbe } from '../js/band.js';

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
// mulberry32: repeatable, and really uncorrelated from pixel to pixel
let seed = 7; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

const w = 320, h = 180, big = 900, tex = new Float32Array(big * big);
for (let k = 0; k < 60; k++) { const fx = (rnd() - 0.5) * 0.12, fy = (rnd() - 0.5) * 0.12, p = rnd() * 6.28, a = 0.5 / Math.sqrt(60); for (let i = 0; i < big * big; i++) tex[i] += a * Math.sin(fx * (i % big) + fy * ((i / big) | 0) + p); }
// the camera: a shoulder in the highlights, then coded brightness (0…255)
const camera = l => { const y = Math.min(1, (1 - Math.exp(-1.5 * l)) / 0.965); return 255 * (y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055); };
// frames of the scene: stops(t), where the camera points (x, y px at time t), how dark the lens's corners are (stops)
function film(N, stops, at, vignette = 0, lost = () => false) {
  const probe = new BandProbe(w, h, 0), ev = new Float32Array(N * EV_N), frames = [], truth = [], times = Float64Array.from({ length: N }, (_, k) => k / 30);
  for (let k = 0; k < N; k++) {
    const px = new Uint8Array(w * h), [dx, dy] = at(k), e = stops(times[k]); truth.push(e);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const X = x + dx, Y = y + dy, xi = X | 0, yi = Y | 0, a = X - xi, b = Y - yi, j = yi * big + xi, r2 = ((2 * x / w - 1) ** 2 + (2 * y / h - 1) ** 2) / 2;
      const v = (tex[j] * (1 - a) + tex[j + 1] * a) * (1 - b) + (tex[j + big] * (1 - a) + tex[j + big + 1] * a) * b;
      px[y * w + x] = Math.max(0, Math.min(255, Math.round(camera(0.2 * 2 ** (1.8 * v + e - vignette * r2 * r2)) + 3 * (rnd() + rnd() + rnd() - 1.5))));
    }
    const ok = !lost(k); ev.set(probe.push(px, [1, 0, dx / h, dy / h], ok).ev, k * EV_N); frames.push(px);
  }
  return { ev, frames, truth, times, N };
}
const ride = t => { const k = [[0, 0], [1, 0], [1.6, 1.6], [2.4, 1.6], [3.1, -1.9], [4.1, -1.9], [4.7, 1.1], [5.5, 1.1], [6.3, -1.2], [7, -1.2], [7.5, 0.2], [99, 0.2]]; let i = 1; while (k[i][0] < t) i++; return k[i - 1][1] + (k[i][1] - k[i - 1][1]) * (t - k[i - 1][0]) / (k[i][0] - k[i - 1][0]); };
const err = (E, truth) => { const m = E.reduce((a, e, k) => a + e / PER_STOP - truth[k], 0) / E.length; return Math.max(...Array.from(E, (e, k) => Math.abs(e / PER_STOP - truth[k] - m))); };
const drift = k => [100 + 0.37 * k, 80 + 0.21 * k];

{   // riding it by hand
  const c = film(240, ride, drift), fit = fitExposure(c.ev), e = err(fit.E, c.truth);
  check('riding the exposure ±2 stops: the track follows', e < 0.4, `worst ${e.toFixed(2)} stops of ${(1.6 + 1.9).toFixed(1)}`);
  check('the camera\'s response: bright areas follow less than middle tones', fit.s[8] < 0.75 * fit.s[4] && fit.s[2] > 0.9, [...fit.s].map(x => x.toFixed(2)).join(' '));
  // the picture after levelling: each tone of the scene stays put
  const spread = table => { const m = [[], [], []]; for (let k = 0; k < c.N; k += 6) { const T = table(k), s = [0, 0, 0], n = [0, 0, 0]; const [dx, dy] = drift(k);
    for (let y = 4; y < h - 4; y += 3) for (let x = 4; x < w - 4; x += 3) { const v = tex[Math.round(y + dy) * big + Math.round(x + dx)], g = v < -0.35 ? 0 : v < 0.35 ? 1 : 2; s[g] += T[c.frames[k][y * w + x]]; n[g]++; } m.forEach((a, g) => a.push(s[g] / n[g])); }
    return m.map(v => Math.max(...v) - Math.min(...v)); };
  const ref = usualLevel(fit.E), raw = spread(() => Float32Array.from({ length: 256 }, (_, v) => v)), left = spread(k => shiftTable(fit.F, ref - fit.E[k]));
  check('levelled: at least three quarters of the swing gone in dark, middle and bright tones', left.every((v, g) => v < 0.25 * raw[g]), `${raw.map(v => v.toFixed(0)).join(' / ')} → ${left.map(v => v.toFixed(0)).join(' / ')} of 255`);
  const sw = exposureSwing(fit.E, c.times); check('says how much it moves', Math.abs(sw.range - 3.5) < 0.6 && sw.jump > 1.5, `${sw.range.toFixed(1)} stops, quickest ${sw.jump.toFixed(1)} at ${sw.at.toFixed(1)} s`);
  const part = Uint8Array.from(c.times, t => (t > 3.2 && t < 4 ? 1 : 0)); check('a section where it holds still reads as steady', exposureSwing(fit.E, c.times, part).range < 0.25);
  check('…and has its own usual level', (usualLevel(fit.E, part) - usualLevel(fit.E)) / PER_STOP < -1);
}
{   // the phone's own jump
  const jump = t => (t < 2 ? 0 : t < 2.4 ? 0.6 * (t - 2) / 0.4 : t < 5 ? 0.6 : t < 6 ? 0.6 * (6 - t) : 0), c = film(240, jump, drift), fit = fitExposure(c.ev), e = err(fit.E, c.truth), sw = exposureSwing(fit.E, c.times);
  check('a 0.6-stop jump and back', e < 0.15 && Math.abs(sw.at - 2.4) < 0.25, `worst ${e.toFixed(2)} stops; jump ${sw.jump.toFixed(2)} at ${sw.at.toFixed(2)} s`);
}
{   // nothing changes. (Not zero: the track leans a little on the picture's overall brightness, and that moves with the view)
  const c = film(240, () => 0, drift), fit = fitExposure(c.ev), sw = exposureSwing(fit.E, c.times);
  check('no creep when nothing changes (8 s)', sw.range < 0.2 && Math.abs(fit.E[239]) / PER_STOP < 0.2, `${sw.range.toFixed(3)} stops`);
}
{   // panning under a lens that darkens the corners by a stop and a half: must not read as the exposure dropping
  const c = film(240, () => 0, k => [40 + 1.9 * k, 60 + 1.2 * k], 1.5), sw = exposureSwing(fitExposure(c.ev).E, c.times);
  check('panning under a lens with dark corners', sw.range < 0.35, `${sw.range.toFixed(2)} stops`);
}
{   // the tracker loses it while the exposure moves
  const c = film(240, ride, drift, 0, k => k > 78 && k < 90), e = err(fitExposure(c.ev).E, c.truth);
  check('tracker lost for 0.4 s in the middle of a change', e < 0.5, `worst ${e.toFixed(2)} stops`);
}
{   // the table
  const F = responseCurve(Float32Array.from([1.05, 1.1, 1.1, 1.08, 1.04, 1, 0.9, 0.72, 0.52, 0.28, 0.1])), id = shiftTable(F, 0), up = shiftTable(F, 0.6), down = shiftTable(F, -0.6);
  check('no shift: nothing changes', id.every((v, i) => Math.abs(v - i) < 0.01));
  check('never reverses tones', [up, down].every(t => t.every((v, i) => !i || v >= t[i - 1] - 1e-4)));
  check('there and back again', Array.from({ length: 180 }, (_, i) => i + 20).every(v => { const u = down[v], i = Math.floor(u), b = up[i] + (u - i) * (up[i + 1] - up[i]); return Math.abs(b - v) < 1.5; }));
  check('white stays pale instead of turning grey', down[255] > 225 && shiftTable(F, -1.2)[255] > 200, `${down[255].toFixed(0)}, ${shiftTable(F, -1.2)[255].toFixed(0)}`);
  check('black stays black', up[0] < 4 && down[0] === 0, up[0].toFixed(1));
}
{   // HDR the browser hands over unconverted: the same curve, restated for ordinary brightness
  const F = responseCurve(new Float32Array(BINS).fill(1));
  for (const [mode, name] of [[1, 'HLG'], [2, 'PQ']]) { const G = fromHdr(F, mode); check(`${name}: still rising, ends in place`, G.every((v, i) => !i || v >= G[i - 1] - 1e-4) && Math.abs(G[0] - F[0]) < 0.5 && Math.abs(G[255] - F[255]) < 0.05 && G.every(Number.isFinite)); }
  // HLG signal 0.5 = 1/12 of peak light, shown at 1000 × (1/12)^1.2 = 51 nits = a quarter of white (203) → 0.537 coded = 137
  const half = fromHdr(Float32Array.from({ length: 256 }, (_, v) => v), 1).findIndex(v => v >= 127.5); check('HLG: signal 0.5 comes out at 137', Math.abs(half - 137) <= 1, String(half));
  check('not HDR: untouched', fromHdr(F, 0) === F);
}
{   // detail that's gone for good: a quarter of the picture pure white for one second of three, half a second of it cut out
  const N = 90, ev = new Float32Array(N * EV_N), T = Float64Array.from({ length: N }, (_, k) => k / 30);
  for (let k = 0; k < N; k++) for (let j = 0; j < NQ; j++) ev[k * EV_N + 2 * BINS + j] = k >= 30 && k < 60 && (j + 0.5) / NQ > 0.75 ? 253 : 20 + 15 * j;
  const all = blownSecs(ev, T), kept = blownSecs(ev, T, Uint8Array.from(T, t => (t >= 1.5 ? 1 : 0)));
  check('seconds filmed pure white, in the parts kept', Math.abs(all - 1) < 0.04 && Math.abs(kept - 0.5) < 0.04, `${all.toFixed(2)} s, ${kept.toFixed(2)} s`);
}
{   // odd input
  const none = fitExposure(new Float32Array(20 * EV_N)); check('nothing to go on: no change, no NaN', none.E.every(v => v === 0) && none.F.every(Number.isFinite));
  const one = fitExposure(new Float32Array(EV_N)); check('a single frame', one.E.length === 1 && one.E[0] === 0);
  check('per frame: changes, shares, brightness spread', EV_N === 2 * BINS + NQ);
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
