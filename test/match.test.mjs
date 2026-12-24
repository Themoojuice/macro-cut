// js/match.js: a made-up spider (orange, teal, yellow, dark) on two different backgrounds; a planted change of light is found again.
import assert from 'node:assert/strict';
import { matchShift, shiftToWB, subjectPoints } from '../js/match.js';
import { wbMatrix } from '../js/look.js';
const enc = l => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.min(1, l) ** (1 / 2.4) - 0.055);
let seed = 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function shot(bg, ev, rg, bgShift, W = 160, H = 90) {
  const rgb = new Uint8Array(W * H * 4), subj = new Uint8Array(W * H * 4), C = [[0.5, 0.16, 0.02], [0.05, 0.3, 0.32], [0.35, 0.33, 0.04], [0.03, 0.025, 0.02]], g = [2 ** (ev + rg), 2 ** ev, 2 ** (ev + bgShift)];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = 4 * (y * W + x), inside = Math.hypot((x - 80) / 40, (y - 45) / 30) < 1, c = inside ? C[Math.floor(x / 9) % 4] : bg, s = (inside ? 0.5 + 0.8 * Math.sin(y / 9) ** 2 : 1) * (0.95 + 0.1 * rnd());
    for (let k = 0; k < 3; k++) rgb[i + k] = enc(c[k] * s * g[k]); subj[i] = inside || rnd() < 0.02 ? 255 : 0;
  }
  return [{ rgb, subj, w: W, h: H }];
}
const ref = subjectPoints(shot([0.02, 0.02, 0.03], 0, 0, 0));
for (const [ev, rg, b] of [[0, 0, 0], [-1, 0, 0], [0.6, 0, 0], [-0.5, 0.15, -0.2], [0.2, -0.2, 0.15]]) {
  const r = matchShift(subjectPoints(shot([0.1, 0.3, 0.02], ev, rg, b)), ref);
  assert.ok(Math.abs(r.ev + ev) < 0.12 && Math.abs(r.rg + rg) < 0.06 && Math.abs(r.bg + b) < 0.08, `planted ${[ev, rg, b]}, found ${[r.ev, r.rg, r.bg]}`); assert.ok(r.fit > 0.8);
}
const w = shiftToWB(0.12, -0.1), M = wbMatrix(w.temp, w.wbTint), v = [0, 1, 2].map(i => M[3 * i] + M[3 * i + 1] + M[3 * i + 2]);
assert.ok(Math.abs(Math.log2(v[0] / v[1]) - 0.12) < 0.02 && Math.abs(Math.log2(v[2] / v[1]) + 0.1) < 0.02, 'the shift becomes the right Temperature and Tint');
assert.equal(subjectPoints(shot([0.1, 0.3, 0.02], -9, 0, 0)), null); assert.equal(matchShift(null, ref), null);
console.log('match ok');
