import assert from 'node:assert/strict';
import { PRESETS, NEUTRAL, KEYS, LIMITS, resolveLook, normLook, defaultLook, applyAdj, adjFor, oneSided, baseOf, wbMatrix, neutralise, tempFor, filmedAt, HSL_BANDS, GRADE_KEYS, TEMP_MIRED } from '../js/look.js';

const near = (a, b) => Math.abs(a - b) < 1e-9;
// all sliders at 0 = preset exactly
for (const p of ['natural', 'pop']) assert.deepEqual(resolveLook({ preset: p, off: false, adj: {} }), PRESETS[p]);
assert.deepEqual(resolveLook({ preset: null, off: false, adj: {} }), { ...NEUTRAL });
// Off ignores preset and tweaks, and is lossless
const L = { preset: 'pop', off: true, adj: { exposure: 0.5 } };
assert.deepEqual(resolveLook(L), { ...NEUTRAL });
L.off = false; assert(near(resolveLook(L).exposure, 1));
// ends reach the limits, both directions, from any preset
for (const k of KEYS) for (const B of [PRESETS.natural, PRESETS.pop, NEUTRAL]) {
  assert(near(applyAdj(k, B[k], 1), LIMITS[k][1]), k);
  assert(near(applyAdj(k, B[k], -1), LIMITS[k][0]), k);
  for (const a of [-0.7, -0.2, 0.3, 0.9]) if (!(a < 0 && oneSided(k, B))) assert(near(adjFor(k, B[k], applyAdj(k, B[k], a)), a), `${k} ${a}`);
}
// monotonic: more slider = more effect
for (const k of KEYS) { let prev = -Infinity; for (let a = -1; a <= 1.0001; a += 0.05) { const v = applyAdj(k, PRESETS.natural[k], a); assert(v >= prev - 1e-12); prev = v; } }
// one-sided only where the preset has none of the effect
assert(oneSided('cas', NEUTRAL) && !oneSided('cas', PRESETS.natural) && !oneSided('exposure', NEUTRAL));
// old absolute looks (first look's units) migrate: old Spood pop -> pop, old untouched -> no preset, extras -> tweaks
const V1_NAT = { cas: 0.35, detail: 0.6, radius: 1.6, denoise: 0.15, exposure: 0, contrast: 0.05, shadows: 0.15, highlights: 0.2, saturation: 0.1, vibrance: 0.25, warmth: 0, tint: 0 };
const V1_POP = { ...V1_NAT, cas: 0.55, detail: 1.1, radius: 1.4, denoise: 0.25, contrast: 0.12, shadows: 0.25, highlights: 0.3, saturation: 0.15, vibrance: 0.45 };
assert.deepEqual(normLook({ ...V1_POP }), { preset: 'pop', off: false, adj: {} });
assert.deepEqual(normLook({ cas: 0, detail: 0, radius: 1.5, denoise: 0, exposure: 0, contrast: 0, shadows: 0, highlights: 0, saturation: 0, vibrance: 0, warmth: 0, tint: 0 }), { preset: null, off: false, adj: {} });
const m = normLook({ ...V1_NAT, exposure: 1 });
assert.deepEqual(m, { preset: 'natural', off: false, adj: { exposure: 0.5 } }); assert(near(resolveLook(m).exposure, 1));
const m2 = normLook({ ...V1_POP, exposure: 0.5, cas: 0.775 });   // halfway from old pop sharpening to the old maximum
assert.equal(m2.preset, 'pop'); assert(near(m2.adj.cas, 0.5)); assert(near(resolveLook(m2).cas, PRESETS.pop.cas + 0.5 * (1 - PRESETS.pop.cas)));
// saved slider positions from the first look keep their meaning; the retired "Detail size" is dropped
assert.deepEqual(normLook({ preset: 'natural', adj: { radius: 0.4, cas: 0.3 } }), { preset: 'natural', off: false, adj: { cas: 0.3 } });
// every renderer setting is there, nothing else
assert.deepEqual(Object.keys(resolveLook(defaultLook())).sort(), [...KEYS].sort());
assert.deepEqual(normLook(null), defaultLook());
assert.deepEqual(normLook({ preset: 'bogus', adj: { cas: 5, nope: 1 } }), { preset: null, off: false, adj: { cas: 1 } });
assert.equal(baseOf({ preset: 'pop' }), PRESETS.pop);

// ── Look v3: white balance ──
const mv = (M, v) => [0, 1, 2].map(i => M[3 * i] * v[0] + M[3 * i + 1] * v[1] + M[3 * i + 2] * v[2]);
const Ylum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
assert.deepEqual(wbMatrix(0, 0), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
for (const [t, n] of [[0.33, 0], [-0.5, 0.3], [1, -1], [0, 0.6]]) assert(Math.abs(Ylum(mv(wbMatrix(t, n), [0.2, 0.2, 0.2])) - 0.2) < 1e-9, 'grey keeps its brightness');
const warm = mv(wbMatrix(0.3, 0), [1, 1, 1]); assert(warm[0] > 1.1 && warm[2] < 0.85, 'temp + is warmer: ' + warm);
const cool = mv(wbMatrix(-0.3, 0), [1, 1, 1]); assert(cool[0] < 0.9 && cool[2] > 1.15, 'temp − is cooler');
const pink = mv(wbMatrix(0, 0.5), [1, 1, 1]); assert(pink[1] < pink[0] && pink[1] < pink[2], 'tint + is pinker: ' + pink);
const green = mv(wbMatrix(0, -0.5), [1, 1, 1]); assert(green[1] > green[0] && green[1] > green[2], 'tint − is greener');
// monotonic in temperature: red/blue keeps rising
{ let prev = -Infinity; for (let t = -1; t <= 1.0001; t += 0.1) { const g = mv(wbMatrix(t, 0), [1, 1, 1]), r = g[0] / g[2]; assert(r > prev); prev = r; } }
// "filmed at 4000 K, should be 5000 K" = 50 mireds; the slider reaches past 3200 K → 5600 K (134 mireds)
assert(near(tempFor(4000, 5000), 50 / TEMP_MIRED)); assert(near(filmedAt(tempFor(4000, 5000), 5000), 4000));
assert(tempFor(3200, 5600) < 1 && tempFor(3200, 5600) > 0.85);
assert.equal(tempFor(2500, 8000), 1); assert.equal(tempFor(8000, 2500), -1);
// the old full "Cool ↔ warm" (red ×1.15, blue ×0.85) only reached ~29 mireds: not enough for 4000 K → 5000 K
{ const g = mv(wbMatrix(29 / TEMP_MIRED, 0), [1, 1, 1]); assert(Math.abs(Math.log(g[0] / g[2]) - Math.log(1.15 / 0.85)) < 0.01, 'old warmth match ' + g); }
// tap-to-pick: a grey card under a known cast comes back to (almost exactly) that setting, and to grey
for (const [t, n] of [[0.33, 0], [-0.4, 0.25], [0.2, -0.3], [0, 0]]) {
  const M = wbMatrix(t, n), det = (m => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]))(M);
  // filmed colour of grey: solve M · c = grey (Cramer)
  const g = [0.25, 0.25, 0.25], col = k => { const A = M.slice(); for (let i = 0; i < 3; i++) A[3 * i + k] = g[i]; return A; };
  const D = m => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const c = [0, 1, 2].map(k => D(col(k)) / det);
  const r = neutralise(c);
  assert(r && Math.abs(r.temp - t) < 0.01 && Math.abs(r.tint - n) < 0.01 && !r.clamped, `pick white ${t},${n} → ${JSON.stringify(r)}`);
  const out = mv(wbMatrix(r.temp, r.tint), c); assert(Math.max(...out) / Math.min(...out) < 1.01, 'comes out grey');
}
assert.equal(neutralise([0.001, 0.001, 0.002]), null, 'too dark to judge');
assert.equal(neutralise([1, 1, 0.9]), null, 'blown');
assert(neutralise([0.01, 0.03, 0.6]).clamped && !neutralise([0.05, 0.1, 0.5]).clamped, 'only a far-off patch is beyond the sliders');
// saved looks from before Look v3: old warmth / tint become the new temperature / tint with the same effect on grey
const mg = normLook({ preset: 'natural', adj: { warmth: 1, tint: -0.4, exposure: 0.2 } });
assert(near(mg.adj.temp, 29 / TEMP_MIRED) && near(mg.adj.wbTint, -0.2) && near(mg.adj.exposure, 0.2) && !('warmth' in mg.adj) && !('tint' in mg.adj));
assert.deepEqual(normLook(mg), mg, 'migration runs once');
const mo = normLook({ ...V1_NAT, warmth: 0.5 }); assert(mo.preset === 'natural' && near(mo.adj.temp, 0.5 * 29 / TEMP_MIRED), JSON.stringify(mo));
// new controls exist, start at 0 in every preset and are two-sided
for (const k of ['temp', 'wbTint', 'whites', 'blacks', 'vignette', ...GRADE_KEYS, ...HSL_BANDS.flatMap(b => [b + 'Hue', b + 'Sat', b + 'Lum'])]) {
  assert(KEYS.includes(k), k); for (const p of ['natural', 'pop']) assert.equal(PRESETS[p][k], 0, k); assert(!oneSided(k, NEUTRAL), k);
}
assert(!KEYS.includes('warmth') && !KEYS.includes('tint'));
console.log('look model: all assertions passed');
