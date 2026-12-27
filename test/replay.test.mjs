// Slow-motion replays: placeReplays / withReplays / outDuration (core.js) and the export's schedule (buildTimeline, engine.js).
// usage: node test/replay.test.mjs
import assert from 'node:assert/strict';
import { REPLAY, conformSegments, fitReplays, outDuration, placeReplays, replaySpeedAt, withFreezes, withReplays } from '../js/core.js';
import { buildTimeline } from '../js/engine.js';

const grid = (fps, secs) => Float64Array.from({ length: Math.round(fps * secs) }, (_, i) => i / fps);
const near = (a, b, tol = 1e-9, m = '') => assert.ok(Math.abs(a - b) <= tol, `${m} ${a} vs ${b}`);
let n = 0; const ok = m => { n++; console.log('ok', m); };
const J = { n: 0, fadeIn: 0, fadeOut: 0, rn: 9 };
const RP = (t, o = {}) => ({ t, before: 0.5, speed: 0.25, deep: true, ...o });
// as the export puts them together (js/app/export.js exportParts)
const parts = (segs, rs, T, base = 1, fps = 30) => fitReplays(conformSegments(withReplays(segs, rs, T, base), base, T, fps), base, fps);
const src = tl => tl.ticks.map(t => t[0] + t[2]);

// nothing to replay: the very same parts, the very same schedule
{
  const T = grid(30, 4), segs = [{ start: 0, end: 4 }];
  assert.equal(withReplays(segs, [], T, 1), segs);
  assert.equal(withReplays(segs, [RP(9)], T, 1), segs);
  assert.equal(buildTimeline({ times: T }, segs, 1, 30, { joins: J }).passes, null);
  ok('no replay (or one that\'s cut away): parts untouched, one pass');
}

// in the middle: every frame at its own speed, once, in order; the replay in between; then the clip carries on
for (const fps of [30, 60, 120]) for (const sp of [0.5, 0.25, 0.125]) for (const deep of [true, false]) {
  const T = grid(fps, 5), out = Math.min(60, fps), t = T[Math.round(2 * fps)], segs = [{ start: 0, end: 5 }], r = RP(t, { speed: sp, deep });
  const [p] = placeReplays(segs, [r], T, 1), w = parts(segs, [r], T, 1, out), name = `${fps} fps ${sp}× ${deep ? 'deep' : 'even'}:`;
  near(p.at, t + REPLAY.beat, 1.01 / fps, name); near(p.start, t - 0.5, 1e-9, name); near(p.end, t + REPLAY.after, 1.01 / fps, name); assert.equal(p.hold, 0); near(p.next, p.at);
  const rp = w.filter(x => x.replay); near(rp[0].start, p.start); near(rp[rp.length - 1].end, p.end);
  for (let i = 1; i < rp.length; i++) near(rp[i].start, rp[i - 1].end, 1e-9, name);   // no gaps, no overlaps
  const tl = buildTimeline({ times: T }, w, 1, out, { interp: true });
  near(tl.duration, outDuration(segs, 1, [], T, [r]), 0.51 / out, name);
  assert.deepEqual(tl.passes.map(x => x.replay), [false, true, false], name);
  const s = src(tl), step = fps / out, normal = [...s.slice(tl.passes[0].from, tl.passes[0].to), ...s.slice(tl.passes[2].from, tl.passes[2].to)];
  for (let i = 1; i < normal.length; i++) near(normal[i] - normal[i - 1], step, 1e-9, name);
  const again = s.slice(tl.passes[1].from, tl.passes[1].to);
  for (let i = 1; i < again.length; i++) assert.ok(again[i] >= again[i - 1] - 1e-9 && again[i] - again[i - 1] <= sp * step + 1.01, `${name} replay runs forwards ${again[i - 1]} → ${again[i]}`);
  // slowest at the moment itself: how long the frames around it are on screen
  const spent = (a, b) => again.filter(x => x >= a * fps && x < b * fps).length / out / (b - a);
  near(spent(t - 0.05, t + 0.05), (deep ? REPLAY.deep : 1) / sp, 0.25 / sp * (fps === 30 ? 1.6 : 1), `${name} at the moment`);
  near(spent(t - 0.5, t - 0.2), 1 / sp, 0.2 / sp, `${name} on the way in`);
}
ok('in the middle: normal, replay, on with the clip (30/60/120 fps, ½ ¼ ⅛, slowing right down or not)');

// Brendan's teleporting spider: 4 s at 30 fps, gone at frame 109, the clip ends 0.33 s later
{
  const T = grid(30, 4), segs = [{ start: 0, end: 4 }], r = RP(T[109]), [p] = placeReplays(segs, [r], T, 1);
  near(p.at, 4); assert.ok(p.hold > 0.3 && p.hold < 0.6, `hold ${p.hold}`); assert.equal(p.next, null);
  const tl = buildTimeline({ times: T }, parts(segs, [r], T), 1, 30, { interp: true, joins: J }), s = src(tl);
  assert.deepEqual(s.slice(0, 120), [...T.keys()], 'all of the clip first, every frame once');
  assert.deepEqual(tl.passes.map(x => x.replay), [false, true]);
  assert.equal(tl.overlaps.filter(Boolean).length, 1); assert.equal(tl.overlaps.find(Boolean), 9);
  const empty = tl.ticks.filter(t => t[1] >= 0 && t[0] >= 110).length - tl.ticks.slice(tl.passes[1].from).filter(t => t[0] >= 110).length;
  assert.ok(empty >= 15, `${empty} frames of empty bark before the replay`);
  // timestamps: 0, 1, 2 … with none missing, except the frames only kept for the dissolve
  const ts = tl.ticks.map(t => t[1]).filter(x => x >= 0); ts.forEach((x, i) => assert.equal(x, Math.round(i * 1e6 / 30)));
  near(ts.length / 30, tl.duration, 0.04);
  ok('at the very end of the clip: holds the last frame for a beat, dissolves in, ends with the replay');
}

// dissolves in and out, with soft joins on as well; nothing else about the joins changes
{
  const T = grid(30, 20), segs = [{ start: 0, end: 4 }, { start: 6, end: 12 }], r = RP(T[60]);
  const tl = buildTimeline({ times: T }, parts(segs, [r], T), 1, 30, { joins: { n: 9, fadeIn: 8, fadeOut: 18, rn: 9 } });
  assert.deepEqual(tl.overlaps.filter(Boolean), [9, 9, 9]);
  const only = buildTimeline({ times: T }, parts(segs, [r], T), 1, 30, { joins: J });
  assert.deepEqual(only.overlaps.filter(Boolean), [9, 9]);   // the cut stays a cut
  ok('dissolves into and out of a replay; soft joins still where they were');
}

// with freezes, slowed parts, splits, cuts and several at once
{
  const T = grid(30, 12), one = [{ start: 0, end: 12 }], t = T[90];
  const fz = withFreezes(one, [{ t, secs: 2 }], T, 1), [p] = placeReplays(fz, [RP(t)], T, 1);
  near(p.at, T[91], 1e-6, 'a freeze on the moment is beat enough');
  near(outDuration(one, 1, [{ t, secs: 2 }], T, [RP(t)]) - outDuration(one, 1, [], T, [RP(t)]), 2);
  const [q] = placeReplays([{ start: 0, end: 12, speed: 0.5 }], [RP(t)], T, 1); near(q.at, t + REPLAY.beat / 2, 0.035);
  // the window stops at cuts, not at splits
  const [c] = placeReplays([{ start: 0, end: 1 }, { start: 2.8, end: 3.5 }, { start: 3.5, end: 3.2 + 0.1 + 1 }, { start: 8, end: 12 }], [RP(t)], T, 1);
  near(c.start, 2.8); near(c.end, T[90] + REPLAY.after, 0.035); near(c.at, T[115], 0.04);
  const [e] = placeReplays([{ start: 0, end: 3.2 }, { start: 8, end: 12 }], [RP(t)], T, 1);
  near(e.at, 3.2); near(e.next, 8); assert.ok(e.hold >= REPLAY.hold); near(e.end, 3.2);
  // two, close together and far apart; each plays once, in order
  for (const [a, b] of [[90, 100], [60, 200], [355, 357]]) {
    const w = parts(one, [RP(T[b]), RP(T[a])], T), ids = [...new Set(w.filter(x => x.replay).map(x => x.replay))];
    assert.deepEqual(ids, [1, 2]);
    const tl = buildTimeline({ times: T }, w, 1, 30, { interp: true, joins: J });
    assert.equal(tl.passes.filter(x => x.replay).length, 2);
    const normal = tl.passes.filter(x => !x.replay).flatMap(x => tl.ticks.slice(x.from, x.to)).map(x => x[0]);
    assert.deepEqual([...new Set(normal)], [...T.keys()], 'the clip itself is all there, in order');
    assert.ok(normal.length - T.length <= 30, 'nothing doubled but the held frame');
  }
  ok('with freezes, slowed parts, cuts, splits, and two at once');
}

// edges: first and last frame, a clip a few frames long, irregular phone timing, per-part looks
{
  const T = grid(30, 3);
  for (const k of [0, 1, 88, 89]) { const w = withReplays([{ start: 0, end: 3 }], [RP(T[k])], T, 1); assert.ok(w.some(x => x.replay)); assert.ok(w.every(x => x.end > x.start && x.speed !== 0 && isFinite(outDuration([{ start: 0, end: 3 }], 1, [], T, [RP(T[k])])))); buildTimeline({ times: T }, w, 1, 30, { interp: true, joins: J }); }
  const S = grid(30, 0.2), w = withReplays([{ start: 0, end: 0.2 }], [RP(S[3])], S, 1); assert.ok(buildTimeline({ times: S }, w, 1, 30, { joins: J }).ticks.length > 6);
  assert.deepEqual(placeReplays([{ start: 0, end: 1 }], [RP(0)], Float64Array.of(0, 0.5), 1), []);
  const V = Float64Array.from({ length: 150 }, (_, i) => i / 30.003 + 0.002 * Math.sin(i * 7)), tl = buildTimeline({ times: V }, withReplays([{ start: 0, end: 5 }], [RP(V[75])], V, 1), 1, 30, { interp: true, joins: J });
  assert.ok(tl.ticks.every(x => x[0] >= 0 && x[0] < 150 && x[2] >= 0 && x[2] < 1 && (x[2] === 0 || x[0] < 149)));
  const L = withReplays([{ start: 0, end: 3, look: { x: 1 } }], [RP(T[30])], T, 1).filter(x => !x.replay); assert.ok(L.length === 2 && L.every(x => x.look.x === 1));
  // ½× of a 60 fps clip in a 30 fps video: real frames only on the way in
  const Q = grid(60, 4), c = parts([{ start: 0, end: 4 }], [RP(Q[120], { speed: 0.5 })], Q); assert.ok(c.find(x => x.replay).conform);
  near(replaySpeedAt(RP(1), 1), 0.25 / 3); near(replaySpeedAt(RP(1), 0.5), 0.25); near(replaySpeedAt(RP(1, { deep: false }), 1), 0.25);
  ok('edges: first and last frames, tiny clips, uneven timing, per-part looks, every frame once');
}
console.log(`${n} replay checks passed`);
