// Best bits (core.js frameFraming / bestBits / joinCount) and soft joins (engine.js buildTimeline + applyJoins).
// Synthetic, well under a second. usage: node test/bestbits.test.mjs
import { frameFraming, bestBits, joinCount, withFreezes, conformSegments, FRAMING_N } from '../js/core.js';
import { buildTimeline } from '../js/engine.js';

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };

// ── frameFraming: a lit block touching the top edge, part of it blown out in one channel ──
{
  const w = 64, h = 36, px = new Uint8Array(w * h * 4);
  for (let y = 0; y < 20; y++) for (let x = 16; x < 48; x++) {
    const i = 4 * (y * w + x); px[i] = 180; px[i + 1] = y < 5 ? 255 : 200; px[i + 2] = 180;
  }
  const f = frameFraming(px, w, h);
  check('framing: blown share = blown rows of the lit block', Math.abs(f[0] - 5 / 20) < 1e-6, f[0].toFixed(3));
  check('framing: touches the top along half its width', Math.abs(f[1] - 0.5) < 1e-6, f[1].toFixed(3));
  check('framing: clear of the other edges', f[2] === 0 && f[3] === 0 && f[4] === 0);
  check('framing: a black frame has nothing blown or touching', frameFraming(new Uint8Array(w * h * 4), w, h).every(v => v === 0));
}

// ── a 40 s clip at 30 fps: a subject swinging through focus every 0.7 s, with a stretch where the frame cuts it off,
// a fast camera sweep, a lost-track moment, and a long sharp, steady stretch at the end ──
const fps = 30, N = 40 * fps, times = Float64Array.from({ length: N }, (_, k) => k / fps);
const sharp = new Float32Array(N), ok = new Uint8Array(N).fill(1), C = [], frm = new Float32Array(N * FRAMING_N);
for (let k = 0; k < N; k++) {
  const t = k / fps;
  sharp[k] = t > 33 ? 30 : 12 + 18 * Math.cos(2 * Math.PI * t / 1.4) ** 2;   // sharp half the time, soft dips ~0.35 s
  let x = 0.002 * k;
  if (t > 20 && t < 21) x += 3 * (t - 20) * (t - 20);   // fast sweep (frame heights)
  C.push([1, 0, x, 0]);
  if (t > 12 && t < 16) frm[FRAMING_N * k + 2] = 0.3;   // the bottom of the frame cuts the subject off
  if (t > 26 && t < 26.5) ok[k] = 0;
}
const inWin = (s, a, b) => s.start < b && s.end > a;
{
  const r = bestBits(times, { sharp, ok, C, frm }, { dark: true });
  const segs = r.segments;
  check('all good: parts either side of the bad stretches', segs.length >= 4, segs.map(s => `${s.start.toFixed(2)}–${s.end.toFixed(2)}`).join(' '));
  check('all good: in clip order, no overlaps', segs.every((s, i) => s.end > s.start && (!i || s.start >= segs[i - 1].end)));
  check('all good: nothing from the cut-off stretch', !segs.some(s => inWin(s, 12.05, 15.95)));
  check('all good: nothing from the sweep or the lost track', !segs.some(s => inWin(s, 20.2, 20.9) || inWin(s, 26.05, 26.45)));
  check('all good: every part at least 0.6 s', segs.every(s => s.end - s.start >= 0.6 - 1e-6));
  check('all good: the long sharp end is kept whole-ish', segs.some(s => s.start <= 33.2 && s.end >= 39.5));
  const last = segs[segs.length - 1];
  check('all good: held frame is the last part\'s last frame', r.hold != null && Math.abs(last.end - 1 / fps - r.hold) < 1e-6, `hold ${r.hold}`);
  check('all good: stats add up', Math.abs(Object.entries(r.stats).filter(([k]) => k !== 'runs').reduce((x, [, v]) => x + v, 0) - 1) < 1e-6);
  check('all good: some frames out for being cut off', r.stats.cutOff > 0.08, JSON.stringify(r.stats));
  // without dark, the cut-off stretch can be kept
  const r2 = bestBits(times, { sharp, ok, C, frm }, { dark: false });
  check('not dark: the edges don\'t count', r2.segments.some(s => inWin(s, 12.5, 15.5)));
  // soft spells shorter than the bridge are carried across: the swing through focus gives parts longer than one peak
  const peaks = segs.filter(s => s.start < 11).map(s => s.end - s.start);
  check('soft dips bridged (parts span more than one focus peak)', Math.max(...peaks) > 1.5, peaks.map(v => v.toFixed(2)).join(' '));
}
{
  const r = bestBits(times, { sharp, ok, C, frm }, { dark: true, target: 8 });
  const kept = r.segments.reduce((x, s) => x + s.end - s.start, 0);
  check('target 8 s: about 8 s kept', kept > 6 && kept < 9.5, kept.toFixed(2));
  check('target 8 s: the long sharp stretch is cut down to its best part, not taken whole', r.segments.every(s => s.end - s.start < 8.6));
  check('target 8 s: in clip order', r.segments.every((s, i) => !i || s.start >= r.segments[i - 1].end));
}
{
  const blurry = new Float32Array(N).fill(5); blurry[0] = 50;   // one sharp frame, the rest equally soft
  const r = bestBits(times, { sharp: blurry, ok, C, frm }, { dark: true });
  check('one odd frame alone makes no part', r.segments.every(s => s.end - s.start >= 0.6 - 1e-6));
}

// ── joinCount ──
check('joinCount: splits and freezes are not cuts', joinCount([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 3, end: 4 }], times) === 1);

// ── soft joins in the export timeline ──
{
  const clip = { times };
  const parts = [{ start: 1, end: 3 }, { start: 5, end: 7 }, { start: 7, end: 8 }, { start: 10, end: 10.5 }, { start: 15, end: 17 }];
  const segs = withFreezes(parts, [{ t: 16, secs: 1 }], times, 1);
  const plain = buildTimeline(clip, segs, 1, 30, {});
  const J = { n: 8, fadeIn: 6, fadeOut: 18 };
  const tl = buildTimeline(clip, segs, 1, 30, { joins: J });
  const outT = tl.ticks.filter(t => t[1] >= 0), keep = tl.ticks.filter(t => t[1] < 0);
  check('joins: timestamps of shown frames step one frame at a time', outT.every((t, i) => t[1] === Math.round(i * 1e6 / 30)));
  // cuts: 3→5, 8→10, 10.5→15 (5→7→8 is a split, the freeze at 16 is contiguous). The 10–10.5 part (15 frames) gives
  // 8 to the dissolve in and keeps one of its own, so its dissolve out shrinks to 6.
  check('joins: three dissolves, the one out of the short part shorter', JSON.stringify(tl.overlaps.slice(0, 4)) === '[8,0,8,6]', JSON.stringify(tl.overlaps));
  check('joins: shown = all ticks − kept', outT.length === plain.ticks.length - keep.length, `${outT.length} vs ${plain.ticks.length} − ${keep.length}`);
  check('joins: duration shrinks by the overlaps', Math.abs(tl.duration - (plain.duration - keep.length / 30)) < 1e-6);
  // every mixed frame comes after the kept frame it mixes with, in drawing (tick) order; weights rise through (0, 1)
  let order = true, wOk = true, lastKeep = new Map(), lastW = -1, slotsSeen = 0;
  tl.ticks.forEach(t => {
    const x = tl.mix.get(t[1]);
    if (x && x.keep != null) { lastKeep.set(x.keep, t[0]); lastW = -1; }
    if (x && x.mix != null) { slotsSeen++; if (!lastKeep.has(x.mix) || lastKeep.get(x.mix) >= t[0]) order = false; if (!(x.w > 0 && x.w < 1 && x.w > lastW)) wOk = false; lastW = x.w; }
  });
  check('joins: each mixed frame has its kept frame drawn first', order && slotsSeen === keep.length, `${slotsSeen} mixed, ${keep.length} kept`);
  check('joins: weights rise through each dissolve', wOk);
  const g = i => { const x = tl.mix.get(outT[i][1]); return x && x.g != null ? x.g : 1; };
  check('joins: fades in from near black', g(0) < 0.05 && g(5) < 1 && g(6) === 1, `${g(0).toFixed(3)} ${g(5).toFixed(3)}`);
  check('joins: fades out to near black', g(outT.length - 1) < 0.01 && g(outT.length - 18) < 1 && g(outT.length - 19) === 1);
  // the held frame (freeze at 16 s) sits inside the fade-out region's reach and is not dissolved into
  check('joins: no dissolve into or out of the freeze', tl.overlaps[segs.findIndex(s => s.freeze) - 1] === 0 && tl.overlaps[segs.findIndex(s => s.freeze)] === 0);
  const none = buildTimeline(clip, segs, 1, 30, {});
  check('joins off: timeline unchanged', none.mix === null && JSON.stringify(none.ticks) === JSON.stringify(plain.ticks));
}

// ── every frame once: parts are [start, end), so a split on a frame shows that frame once, and a part's length is its
// own frames (best bits ends its parts exactly on the next frame's time) ──
{
  const clip = { times }, parts = [{ start: 2, end: times[90] }, { start: times[90], end: times[120] }, { start: times[150], end: times[171] }];
  const cs = conformSegments(parts, 0.8, times, 24);
  const tl = buildTimeline(clip, cs, 0.8, 24, {});
  const fr = tl.ticks.map(t => t[0]), seen = new Set(fr);
  check('every frame once: the frame at a split shows once', fr.length === seen.size, `${fr.length} ticks, ${seen.size} frames`);
  check('every frame once: each part is its own frames', fr.length === (90 - 60) + 30 + 21, `${fr.length}`);
  check('every frame once: length = frames ÷ 24', Math.abs(tl.duration - fr.length / 24) < 1e-6, `${tl.duration.toFixed(4)} vs ${(fr.length / 24).toFixed(4)}`);
}

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
