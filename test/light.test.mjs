// Auto light (js/light.js) and the look settings it uses. A few seconds. (Even out brightness: expo.test.mjs)
// usage: node test/light.test.mjs
import { autoLight, toLin } from '../js/light.js';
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
  return { rgb, subj, w: W, h: H };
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
  check('a black picture gives no answer', autoLight([{ rgb: new Uint8Array(W * H * 4), subj: null, w: W, h: H }], defaultLook()) === null);
}

check('toLin', Math.abs(toLin(0.5) - 0.2140) < 1e-3);
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
