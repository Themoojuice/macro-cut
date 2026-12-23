// Light maths (js/light.js), the brightness measurement (js/band.js exposureStep) and the new look settings. A few seconds.
// usage: node test/light.test.mjs
import { autoLight, exposureTrack, exposureSwing, evenGains, EVEN_MAX, toLin } from '../js/light.js';
import { BandProbe } from '../js/band.js';
import { LIMITS, PRESETS, resolveLook, defaultLook, normLook, oneSided } from '../js/look.js';

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
// mulberry32: repeatable, and really uncorrelated from pixel to pixel (a simple LCG isn't, and fakes a creep)
let seed = 7; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

// ── settings ──
check('clarity goes both ways, glow only up', LIMITS.clarity[0] < 0 && oneSided('glow', PRESETS.natural));
check('Natural and Spood pop leave clarity and glow alone; UV glow has a little glow', PRESETS.natural.clarity === 0 && PRESETS.pop.glow === 0 && PRESETS.uv.glow > 0 && PRESETS.uv.glow < 0.5);
check('looks saved before today read back with clarity and glow at the preset', (() => { const L = resolveLook(normLook({ preset: 'natural', adj: { exposure: 0.2 } })); return L.clarity === 0 && L.glow === 0; })());

// ── Auto light ── a dark, textured subject in the middle of a paler, out-of-focus background; `stops` under or over
const W = 160, H = 90;
function scene({ stops = 0, bg = 0.45, body = 0.06, haze = 0, black = false } = {}) {
  const rgb = new Uint8Array(W * H * 4), subj = new Uint8Array(W * H * 4); seed = 7;
  const enc = l => { l = Math.min(1, Math.max(0, l)); return l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = 4 * (y * W + x), on = Math.hypot((x - 80) / 38, (y - 45) / 26) < 1, t = rnd();
    let l = on ? body * (0.25 + 2.2 * t * t) + (t > 0.97 ? 0.6 : 0) : black ? 0.0008 : bg * (0.85 + 0.3 * x / W);
    l *= 2 ** stops;
    const g = enc(l) * (1 - haze) + haze * 0.55;
    rgb[i] = 255 * g * (on ? 1 : 0.9); rgb[i + 1] = 255 * g; rgb[i + 2] = 255 * g * (on ? 0.85 : 0.75); rgb[i + 3] = 255; subj[i] = on ? 255 : 0;
  }
  return { rgb, subj, w: W, h: H, gain: 1 };
}
const auto = (o, look = defaultLook()) => autoLight([scene(o)], look);
{
  const ok = auto(), under = auto({ stops: -1.5 }), over = auto({ stops: 1 }), haze = auto({ haze: 0.35 });
  check('1.5 stops under: exposure goes up', under.adj.exposure > 0.2 && under.after.f50 > under.before.f50 + 0.05, `exposure ${under.adj.exposure}, middle ${under.before.f50.toFixed(2)} → ${under.after.f50.toFixed(2)}`);
  check('1 stop over: exposure comes down or bright areas calmed', over.adj.exposure < ok.adj.exposure + 1e-9 && over.after.f75 <= over.before.f75 + 0.01, `exposure ${over.adj.exposure} vs ${ok.adj.exposure}`);
  const sp = m => m.f995 - m.f1;
  check('hazy: more contrast, and darks no lighter', haze.adj.contrast > 0.1 && sp(haze.after) > sp(haze.before) + 0.05 && haze.after.f1 <= haze.before.f1, `contrast ${haze.adj.contrast}, dark to light ${sp(haze.before).toFixed(2)} → ${sp(haze.after).toFixed(2)}`);
  check('nothing newly blown', [ok, under, over, haze].every(r => r.after.blown <= r.before.blown + 0.004));
  const b = auto({ body: 0.012 });
  check('very dark subject: shadows open up', b.after.s10 > b.before.s10 && b.adj.shadows > 0, `shadows ${b.adj.shadows}, subject darks ${b.before.s10.toFixed(2)} → ${b.after.s10.toFixed(2)}`);
  const d = auto({ black: true, body: 0.25 });
  check('black background: judged on the subject, Blacks left to the preset', d.dark && !('blacks' in d.adj));
  check('same picture, same answer', JSON.stringify(auto().adj) === JSON.stringify(ok.adj));
  const again = autoLight([scene({ stops: -1.5 })], { preset: 'natural', off: false, adj: { ...under.adj, exposure: -0.9 } });
  check('starts from the preset, not from where the sliders are', JSON.stringify(again.adj) === JSON.stringify(under.adj));
  check('every slider within its range', [ok, under, over, haze, b, d].every(r => Object.values(r.adj).every(v => v >= -1 && v <= 1)));
  check('a black picture gives no answer', autoLight([{ rgb: new Uint8Array(W * H * 4), subj: null, w: W, h: H, gain: 1 }], defaultLook()) === null);
  const lit = scene({ stops: -1.5 }); lit.gain = 2 ** 1.5;
  check('evened-out frames are judged as they will look', Math.abs(autoLight([lit], defaultLook()).after.f50 - ok.after.f50) < 0.04);
}

// ── measuring exposure changes ── a textured scene drifting by fractions of a pixel, noise, a 0.6-stop jump, then back
{
  const w = 320, h = 180, big = 700, tex = new Float32Array(big * big);
  for (let k = 0; k < 60; k++) { const fx = (rnd() - 0.5) * 0.12, fy = (rnd() - 0.5) * 0.12, p = rnd() * 6.28, a = 0.5 / Math.sqrt(60); for (let i = 0; i < big * big; i++) tex[i] += a * Math.sin(fx * (i % big) + fy * ((i / big) | 0) + p); }
  const N = 240, probe = new BandProbe(w, h, 0), ev = new Float32Array(N), sh = new Float32Array(N), truth = [], times = Float64Array.from({ length: N }, (_, k) => k / 30);
  const stop = t => t < 2 ? 0 : t < 2.4 ? 0.6 * (t - 2) / 0.4 : t < 5 ? 0.6 : t < 6 ? 0.6 * (6 - t) : 0;
  for (let k = 0; k < N; k++) {
    const px = new Uint8Array(w * h), dx = 100 + 0.37 * k, dy = 80 + 0.21 * k, g = 2 ** stop(times[k]); truth.push(stop(times[k]));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const X = x + dx, Y = y + dy, xi = X | 0, yi = Y | 0, a = X - xi, b = Y - yi, j = yi * big + xi;
      const v = (tex[j] * (1 - a) + tex[j + 1] * a) * (1 - b) + (tex[j + big] * (1 - a) + tex[j + big + 1] * a) * b;
      const lin = 0.18 * 2 ** (1.6 * v) * g, c = 255 * (1.055 * Math.min(1, lin) ** (1 / 2.4) - 0.055) + 3 * (rnd() + rnd() + rnd() - 1.5);
      px[y * w + x] = Math.max(0, Math.min(255, Math.round(c)));
    }
    const r = probe.push(px, [1, 0, dx / h, dy / h], true); ev[k] = r.ev[0]; sh[k] = r.ev[1];
  }
  const E = exposureTrack(ev, sh), err = Math.max(...E.map((e, k) => Math.abs(e - truth[k])));
  check('exposure track follows a 0.6-stop jump and back', err < 0.08, `worst error ${err.toFixed(3)} stops`);
  check('back to where it started once the exposure is', Math.abs(E[N - 1]) < 0.08, E[N - 1].toFixed(3));
  const s = exposureSwing(E, times);
  check('swing and its moment', Math.abs(s.range - 0.6) < 0.08 && s.jump > 0.5 && Math.abs(s.at - 2.4) < 0.15, `${s.range.toFixed(2)} stops, jump ${s.jump.toFixed(2)} at ${s.at.toFixed(2)} s`);
  const g = evenGains(E), left = truth.map((e, k) => e + g[k]), sp = Math.max(...left) - Math.min(...left);
  check('evened out: under 0.12 stops left of 0.6', sp < 0.12, sp.toFixed(3));
  const half = evenGains(E, null, 0.5); check('strength 50% does half', Math.abs(half[100] - 0.5 * g[100]) < 1e-6);
  const kept = Uint8Array.from(times, t => (t > 2.6 && t < 4.8 ? 1 : 0)), gk = evenGains(E, kept);
  check('the kept part\'s own level is the reference', Math.abs(gk[120]) < 0.03 && gk[30] > 0.4, `${gk[120].toFixed(3)}, before it ${gk[30].toFixed(2)}`);
}
{   // nothing changes for 8 s, drifting by sub-pixel steps with noise: the track must not creep
  const w = 320, h = 180, N = 240, probe = new BandProbe(w, h, 0), ev = new Float32Array(N), sh = new Float32Array(N);
  for (let k = 0; k < N; k++) {
    const px = new Uint8Array(w * h), dx = 0.37 * k, dy = 0.21 * k;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = Math.round(120 + 40 * Math.sin((x + dx) * 0.05) * Math.cos((y + dy) * 0.06) + 4 * (rnd() + rnd() + rnd() - 1.5));
    const r = probe.push(px, [1, 0, dx / h, dy / h], true); ev[k] = r.ev[0]; sh[k] = r.ev[1];
  }
  const E = exposureTrack(ev, sh); check('no creep when nothing changes (8 s, 240 frames)', Math.abs(E[N - 1]) < 0.02, `${E[N - 1].toFixed(4)} stops`);
}
{
  const E = Float32Array.from({ length: 100 }, (_, k) => (k < 50 ? 0 : 5));
  check('never more than the limit', evenGains(E).every(v => Math.abs(v) <= EVEN_MAX + 1e-6));
  const ev = new Float32Array(10).fill(0.1), sh = new Float32Array(10).fill(0.5); sh[4] = 0.01; ev[6] = NaN;
  const T = exposureTrack(ev, sh); check('frames that couldn\'t be judged hold the level', T[4] === T[3] && T[6] === T[5] && T[9] > T[7]);
}
check('toLin', Math.abs(toLin(0.5) - 0.2140) < 1e-3);
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
