import assert from 'node:assert/strict';
import { PRESETS, NEUTRAL, KEYS, LIMITS, resolveLook, normLook, defaultLook, applyAdj, adjFor, oneSided, baseOf } from '../js/look.js';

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
console.log('look model: all assertions passed');
