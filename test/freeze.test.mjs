// Freeze frames: withFreezes / outDuration (core.js) and the export's frame schedule (buildTimeline, engine.js).
// usage: node test/freeze.test.mjs
import assert from 'node:assert/strict';
import { withFreezes, outDuration } from '../js/core.js';
import { buildTimeline } from '../js/engine.js';

const grid = (fps, secs) => Float64Array.from({ length: Math.round(fps * secs) }, (_, i) => i / fps);
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
let n = 0; const ok = m => { n++; console.log('ok', m); };

// lengths: each freeze adds exactly its secs, at any part speed
{
  const T = grid(30, 10), segs = [{ start: 0, end: 4 }, { start: 6, end: 10, speed: 0.5 }];
  const fz = [{ t: 1.5, secs: 2 }, { t: 5, secs: 3 } /* in the cut-away gap */, { t: 7, secs: 1 }];
  const e = withFreezes(segs, fz, T, 1);
  assert.equal(e.filter(x => x.freeze).length, 2);
  near(outDuration(segs, 1, fz, T), 4 + 8 + 2 + 1, 1e-9);
  near(outDuration(segs, 1, [], T), 12);
  near(outDuration(segs, 2, fz, T), 2 + 8 + 2 + 1);   // whole-clip speed only applies to parts without their own
  const held = e.find(x => x.freeze === 2);
  near(held.start, 1.5); near(held.end, 1.5 + 1 / 30);   // the frozen frame's own slot
  ok('each freeze adds exactly its length; cut-away freezes do nothing');
}

// the export's frames: frame k held for its slot + secs, then the clip carries on with k+1, nothing doubled or lost
for (const fps of [30, 60]) for (const secs of [2, 0.5, 1.3]) {
  const T = grid(fps, 2.5), k = Math.round(fps), segs = [{ start: 0, end: 2.5 }];
  const tl = buildTimeline({ times: T }, withFreezes(segs, [{ t: T[k], secs }], T, 1), 1, fps, { interp: true });
  const f = tl.ticks.map(t => t[0]);
  assert.ok(tl.ticks.every(t => t[2] === 0), 'no in-between frames at normal speed or in a hold');
  const runs = []; for (const x of f) { if (runs.length && runs[runs.length - 1][0] === x) runs[runs.length - 1][1]++; else runs.push([x, 1]); }
  const r = runs.find(([x]) => x === k);
  assert.equal(r[1], 1 + Math.round(secs * fps), `fps ${fps} secs ${secs}: frame ${k} shows ${r[1]} times`);
  assert.ok(runs.every(([x, c]) => x === k || c === 1), `fps ${fps} secs ${secs}: a frame other than the frozen one repeats: ${JSON.stringify(runs.filter(([x, c]) => x !== k && c > 1))}`);
  assert.deepEqual(runs.map(([x]) => x), [...T.keys()], 'every frame shows, in order');
  near(tl.duration, 2.5 + secs, 1e-9);
}
ok('export: frozen frame held for its slot + secs; every other frame exactly once (30/60 fps, whole and odd lengths)');

// in a slowed part with smooth slow motion: the hold has no in-between frames, the rest of the part still does
{
  const T = grid(30, 3), segs = [{ start: 0, end: 3, speed: 0.5 }];
  const tl = buildTimeline({ times: T }, withFreezes(segs, [{ t: T[45], secs: 1 }], T, 1), 1, 30, { interp: true });
  const held = tl.ticks.filter(t => t[0] === 45 && t[2] === 0).length;
  assert.ok(held >= 30 + 1, `frame 45 held ${held} ticks`);
  assert.ok(tl.ticks.some(t => t[2] > 0), 'slowed part keeps its in-between frames');
  near(tl.duration, 6 + 1);
  ok('slowed part: hold is a plain frame, in-betweens elsewhere');
}

// edges: last frame of a part, the very end (belongs to nothing), per-part look carried, two freezes back to back
{
  const T = grid(30, 2);
  const e1 = withFreezes([{ start: 0, end: 2 }], [{ t: T[59], secs: 1 }], T, 1);
  assert.equal(e1.length, 2); assert.ok(e1[1].freeze === 1 && e1[1].end <= 2 + 1e-9);
  assert.equal(withFreezes([{ start: 0, end: 2 }], [{ t: 2, secs: 1 }], T, 1).length, 1);
  assert.equal(withFreezes([{ start: 0, end: 2, look: { x: 1 } }], [{ t: 1, secs: 1 }], T, 1)[1].look.x, 1);
  const two = [{ t: T[30], secs: 1 }, { t: T[31], secs: 0.5 }];
  near(outDuration([{ start: 0, end: 2 }], 1, two, T), 3.5);
  const tl = buildTimeline({ times: T }, withFreezes([{ start: 0, end: 2 }], two, T, 1), 1, 30, {});
  assert.equal(tl.ticks.filter(t => t[0] === 30).length, 31); assert.equal(tl.ticks.filter(t => t[0] === 31).length, 16);
  ok('edges: last frame, part end, per-part look, back-to-back freezes');
}
console.log(`${n} freeze checks passed`);
