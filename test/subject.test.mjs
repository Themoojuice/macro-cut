// Where the spider is, over time (js/subject.js), on a made-up scene whose answer is known: a textured spider walking over
// textured bark while the camera moves, with a network that sometimes misses it, sees something else, or sees too much.
import { buildTrack, evenHelps, followTap, grid, gridSize, holdColour, levelOf, lookGap, looksBetween, looksFor, lookSize, maskAt, overTime, remember, ride, small, steppingStones, vote, walk } from '../js/subject.js';
let bad = 0; const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${x !== '' ? `  ${x}` : ''}`); if (!ok) bad++; };
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const W = 160, H = 90, noise = (n, s) => { const t = Float32Array.from({ length: n * n }, rnd); return (x, y) => { x = ((x * s) % n + n) % n; y = ((y * s) % n + n) % n; const i = x | 0, j = y | 0, u = x - i, v = y - j, g = (a, b) => t[(b % n) * n + a % n]; return (g(i, j) * (1 - u) + g(i + 1, j) * u) * (1 - v) + (g(i, j + 1) * (1 - u) + g(i + 1, j + 1) * u) * v; }; };
const bark = noise(64, 30), hair = noise(32, 20);
// where the spider's middle is (world), and the camera (frame → world)
const at = t => [-0.3 + 0.12 * t, 0.05 * Math.sin(t)], cam = t => [1, 0.01 * Math.sin(t), 0.06 * Math.sin(0.8 * t), 0.04 * Math.cos(t)];
const R = 0.13, world = (C, x, y) => { const X = (x + 0.5 - W / 2) / H, Y = (y + 0.5) / H - 0.5; return [C[0] * X - C[1] * Y + C[2], C[1] * X + C[0] * Y + C[3]]; };
function scene(t, { gone = false, gain = 1, stem = false, spot = null } = {}) {
  const C = cam(t), [sx, sy] = spot || at(t), px = new Uint8Array(4 * W * H), truth = new Float32Array(W * H), st = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [X, Y] = world(C, x, y), d = Math.hypot((X - sx) / 1.3, Y - sy) / R, on = !gone && d < 1, i = y * W + x, s = stem && !on && Math.abs(Y - sy - 0.2) < 0.08;
    const c = on ? [60 + 90 * hair(X - sx, Y - sy), 50 + 70 * hair(X - sx, Y - sy), 45 + 60 * hair(X - sx, Y - sy)] : s ? [120, 160 + 20 * bark(X, Y), 40] : [90 + 110 * bark(X, Y), 80 + 95 * bark(X, Y), 70 + 80 * bark(X, Y)];
    for (let q = 0; q < 3; q++) px[4 * i + q] = Math.max(0, Math.min(255, Math.round(c[q] * gain))); px[4 * i + 3] = Math.round(0.299 * px[4 * i] + 0.587 * px[4 * i + 1] + 0.114 * px[4 * i + 2]);
    truth[i] = on ? 1 : 0; st[i] = s ? 1 : 0;
  }
  return { t, C, px, truth, st };
}
const iou = (a, b) => { let i = 0, u = 0; for (let k = 0; k < a.length; k++) { i += Math.min(a[k], b[k]); u += Math.max(a[k], b[k]); } return u ? i / u : 1; }, f8 = m => Float32Array.from(m, v => v / 255), sum = m => m.reduce((a, v) => a + v, 0);

// sizes
{ const [w, h] = lookSize(16 / 9); check('the size it looks at: the clip\'s own shape, a multiple of 8, about 100 000 pixels', w % 8 === 0 && h % 8 === 0 && Math.abs(w / h - 16 / 9) < 0.05 && w * h > 80000 && w * h < 125000, `${w}×${h}, upright ${lookSize(9 / 16).join('×')}`); check('grid', gridSize(16 / 9, 160).join() === '160,90' && gridSize(9 / 16, 160).join() === '90,160'); }
{ const w = 320, h = 180, px = new Uint8Array(4 * w * h), m = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) { px[4 * i] = 200; px[4 * i + 1] = 100; px[4 * i + 2] = 50; px[4 * i + 3] = 255; m[i] = i % w < 160 ? 255 : 0; }
  const s = small(px, m, w, h, 160, 90), g = grid(s.px, s.net, 160, 90); check('made small and opened again: same colour, same mask', Math.abs(s.px[0] - 200) <= 1 && Math.abs(s.px[1] - 100) <= 1 && Math.abs(s.px[2] - 50) <= 1 && Math.abs(g.V[0] - 124) <= 1.5 && g.m[10] === 1 && g.m[150] === 0, [...s.px.slice(0, 4)].join()); }

// which frames
{ const T = Array.from({ length: 900 }, (_, i) => i / 30), keys = Array.from({ length: 30 }, (_, i) => i), a = looksFor([{ start: 0, end: 30 }], T, keys), b = looksFor([{ start: 2.03, end: 4.98 }, { start: 20, end: 20.2 }], T, keys);
  check('a 30 s clip: 30 to 40 looks, first and last frame included', a.length >= 28 && a.length <= 41 && a[0] === 0 && a.at(-1) === 899, a.length); check('only the kept parts, their ends included', b.every(i => (T[i] >= 2 && T[i] <= 5) || (T[i] >= 19.98 && T[i] <= 20.22)) && b.includes(61) && b.includes(149) && b.includes(600), b.length); check('most of them on key frames, which cost nothing extra to decode', a.filter(i => i % 30 === 0).length > 0.7 * a.length);
  check('a clip of one frame', looksFor([{ start: 0, end: 0 }], [0], [0]).join() === '0'); }

// the track between looks: spider and camera both moving
const looks = Array.from({ length: 13 }, (_, k) => scene(0.5 * k));
{ const T = buildTrack(looks.map(q => ({ t: q.t, C: q.C, m: q.truth })), W, H); let worst = 1; for (let t = 0; t <= 6; t += 0.13) { const s = scene(t); worst = Math.min(worst, iou(f8(maskAt(T, t, s.C)), s.truth)); } check('between looks the mask rides along with camera and spider', worst > 0.8, worst.toFixed(2));
  const a = maskAt(T, -3, looks[0].C), b = maskAt(T, 99, looks[12].C); check('before the first look and after the last: held', iou(f8(a), looks[0].truth) > 0.85 && iou(f8(b), looks[12].truth) > 0.85); }

// a network that misses it (3, 4, 8), sees bark instead (6), sees only a leg (10); brightness changing all the while
{ const S = Array.from({ length: 13 }, (_, k) => scene(0.5 * k, { gain: 1 + 0.35 * Math.sin(k) })), M = S.map(q => Float32Array.from(q.truth)); for (const k of [3, 4, 8]) M[k].fill(0); M[6].fill(0); for (let y = 5; y < 20; y++) for (let x = 120; x < 140; x++) M[6][y * W + x] = 1; M[10] = M[10].map((v, i) => (i % W < 70 ? v : 0));
  const G = S.map((q, k) => grid(q.px, Uint8Array.from(M[k], v => 255 * v), W, H)), at2 = S.map(q => ({ t: q.t, C: q.C })), out = remember(G, await vote(G, M, at2), at2), v = out.map((m, k) => iou(m, S[k].truth));
  check('looks where it was missed get it back', [3, 4, 8].every(k => v[k] > 0.75), [3, 4, 8].map(k => v[k].toFixed(2)).join(' ')); check('a bit of bark picked instead is thrown out', v[6] > 0.75 && out[6][10 * W + 130] < 0.35, v[6].toFixed(2)); check('the good ones stay good', [0, 1, 2, 5, 7, 9, 11, 12].every(k => v[k] > 0.75), v.map(x => x.toFixed(2)).join(' ')); check('half of it seen: made whole', v[10] > 0.8); }
// …but a spider that has really gone stays gone, and so does one that was never there
{ const S = Array.from({ length: 12 }, (_, k) => scene(0.5 * k, { gone: k > 6 })), M = S.map(q => Float32Array.from(q.truth)), G = S.map((q, k) => grid(q.px, Uint8Array.from(M[k], v => 255 * v), W, H)), out = remember(G, M, S.map(q => ({ t: q.t, C: q.C }))); check('gone is gone: bare bark isn\'t lit', out.slice(7).every(m => sum(m) < 5), out.slice(7).map(m => Math.round(sum(m))).join(' '));
  const none = S.map(() => new Float32Array(W * H)); check('nothing found anywhere: nothing made up', remember(G, none, S.map(q => ({ t: q.t, C: q.C }))).every(m => sum(m) === 0)); check('one look only', remember([G[0]], [M[0]], [{ t: 0, C: S[0].C }]).length === 1); }

// a tap: the network took spider and stem as one
{ const S = Array.from({ length: 13 }, (_, k) => scene(0.5 * k, { stem: true })), G = S.map(q => grid(q.px, Uint8Array.from(q.truth, (v, i) => 255 * Math.max(v, q.st[i])), W, H)), k = 5, [wx, wy] = at(S[k].t), C = S[k].C, dx = wx - C[2], dy = wy - C[3], n2 = C[0] ** 2 + C[1] ** 2, x = ((C[0] * dx + C[1] * dy) / n2) * H + W / 2 - 0.5, y = ((C[0] * dy - C[1] * dx) / n2 + 0.5) * H - 0.5, t0 = performance.now();
  const out = followTap(G, S.map(q => q.C), { k, x, y }), ms = performance.now() - t0, v = out.map((m, j) => iou(m, S[j].truth)); check('one tap on the spider leaves the stem out, in the whole clip', Math.min(...v) > 0.6 && v.reduce((a, b) => a + b) / v.length > 0.72, `${Math.min(...v).toFixed(2)} at worst, ${Math.round(ms)} ms`); }

// a tap on one the network can't see at all (perfect camouflage to it): followed by its pattern
{ const S = Array.from({ length: 13 }, (_, k) => scene(0.5 * k)), G = S.map(q => grid(q.px, new Uint8Array(W * H), W, H)), k = 6, [wx, wy] = at(S[k].t), C = S[k].C, dx = wx - C[2], dy = wy - C[3], n2 = C[0] ** 2 + C[1] ** 2, x = ((C[0] * dx + C[1] * dy) / n2) * H + W / 2 - 0.5, y = ((C[0] * dy - C[1] * dx) / n2 + 0.5) * H - 0.5;
  const out = remember(G, followTap(G, S.map(q => q.C), { k, x, y }), S.map(q => ({ t: q.t, C: q.C })), { sure: [k] }), on = out.map((m, j) => { let a = 0, b = 0; m.forEach((v, i) => { a += v; b += v * S[j].truth[i]; }); return a > 40 ? b / a : 0; }); check('tapped where the network sees nothing: the light stays on it all through', on.every(v => v > 0.8), on.map(v => v.toFixed(1)).join(' ')); }

// where to look again
{ const q = [0, 1, 2].map(k => ({ t: k, C: [1, 0, 0, 0], m: new Float32Array(W * H) })), put = (m, cx) => { for (let y = 35; y < 55; y++) for (let x = cx; x < cx + 20; x++) m[y * W + x] = 1; }; put(q[0].m, 10); put(q[1].m, 12); put(q[2].m, 120); const T = buildTrack(q, W, H), times = Array.from({ length: 61 }, (_, i) => i / 30); check('a jump between two looks: another look half way, and only there', looksBetween({ ...T, t: [0, 1, 2] }, [0, 30, 60], times).join() === '45', looksBetween(T, [0, 30, 60], times).join()); }

// the phone's white balance drifting from 6 s on: blue up by a quarter of a stop
{ const S = Array.from({ length: 24 }, (_, k) => scene(0.5 * k, { gain: 1 + 0.2 * Math.sin(k) })), blue = k => 0.25 * Math.min(1, Math.max(0, (k - 12) / 2)), px = S.map((q, k) => q.px.map((v, i) => (i % 4 === 2 ? Math.round(255 * Math.min(1, (v / 255) * 2 ** (blue(k) / 2.2))) : v))), D = holdColour(px, S.map(q => q.truth.map(v => 255 * v)), S.map(q => ({ t: q.t, C: q.C })), W, H), step = D.bg[4] - D.bg[20];
  check('white balance drift found on the background and put right', Math.abs(step - 0.25) < 0.06 && D.rg.every(v => Math.abs(v) < 0.02), step.toFixed(2)); check('…and nothing done to a clip without any', (d => d.rg.every(v => Math.abs(v) < 0.02) && d.bg.every(v => Math.abs(v) < 0.02))(holdColour(S.map(q => q.px), S.map(q => q.truth.map(v => 255 * v)), S.map(q => ({ t: q.t, C: q.C })), W, H))); }
{ check('looks per clip: 0.5 s apart, further in long ones, never over 2 s', lookGap(8) === 0.5 && lookGap(60) < 1.2 && lookGap(240) < 1.8 && lookGap(3600) < 2); }
// it sits still, then jumps just before the next look: the line between the two has it half way too early
{ const A = [-0.3, 0], B = [0.1, 0.1], S = [scene(0, { spot: A }), scene(1, { spot: B }), scene(2, { spot: B })], at3 = S.map(q => ({ t: q.t, C: q.C })), M = S.map(q => q.truth), G = S.map(q => grid(q.px, new Uint8Array(W * H), W, H)), looks3 = S.map(q => ({ t: q.t, C: q.C, m: q.truth })), T = buildTrack(looks3, W, H), half = scene(0.5, { spot: A }), late = scene(1.5, { spot: B }), mid = q => ({ t: q.t, C: q.C, g: grid(q.px, new Uint8Array(W * H), W, H) });
  const st = steppingStones(T, G, M, at3, [mid(half), mid(late)]), T2 = buildTrack([...looks3, ...st].sort((p, q) => p.t - q.t), W, H), before = iou(f8(maskAt(T, 0.5, half.C)), half.truth), after = iou(f8(maskAt(T2, 0.5, half.C)), half.truth);
  check('a jump: found where it really was in between', st.length === 1 && st[0].t === 0.5 && after > 0.8 && before < 0.3, `${before.toFixed(2)} → ${after.toFixed(2)}`); }
// the phone shakes there and back between two looks 0.2 s apart, faster than the camera's path knows: every frame there is checked
{ const T = Array.from({ length: 33 }, (_, i) => i / 30), jerk = { 13: 0.07, 14: 0.1, 15: -0.09 }, spot = i => [-0.1 + (jerk[i] || 0), 0.02], still = i => scene(0, { spot: spot(i) }), fr = [0, 11, 17, 32], S = fr.map(still), C = S[0].C, L = fr.map((i, k) => ({ i, t: T[i], C, m: S[k].truth, seen: true })), G = S.map(q => grid(q.px, new Uint8Array(W * H), W, H)); let reads = 0;
  const st = await walk(L, G, { w: W, h: H, times: T, cam: () => C, read: async list => { reads += list.length; return new Map(list.map(i => [i, grid(still(i).px, new Uint8Array(W * H), W, H)])); } }), tr = x => buildTrack([...L, ...x.map(q => ({ ...q, t: T[q.i], C }))].sort((p, q) => p.t - q.t), W, H), on = x => Math.min(...T.map((t, i) => iou(f8(maskAt(tr(x), t, C)), still(i).truth)));

  check('a shake of the phone between two close looks: followed frame by frame', on([]) < 0.6 && on(st) > 0.8, `${on([]).toFixed(2)} → ${on(st).toFixed(2)} at worst, ${st.length} masks added`); check('…and nowhere else', reads < 10, `${reads} frames read`); }
// how bright
{ const v = Float32Array.from({ length: 1000 }, (_, i) => (i < 300 ? 60 : 200)), m = Float32Array.from({ length: 1000 }, (_, i) => (i < 300 ? 1 : 0)); check('its brightness is the spider\'s, not the picture\'s', Math.abs(levelOf(v, m) - 60) < 1.5, levelOf(v, m).toFixed(1)); check('not there: no number', Number.isNaN(levelOf(v, new Float32Array(1000)))); }
// the ride
{ const t = Array.from({ length: 25 }, (_, i) => i / 2), flat = ride(t, t.map((_, i) => 0.1 * Math.sin(i))); check('a steady spider is left alone', flat.every(v => Math.abs(v) < 0.03));
  const step = ride(t, t.map((_, i) => (i < 12 ? 0 : -1))); check('into shade for good: most of it made up for, both sides meeting', step[3] - step[20] < -0.55, `${step[3].toFixed(2)} → ${step[20].toFixed(2)}`); const blip = ride(t, t.map((_, i) => (i === 12 ? -1.5 : 0))); check('a glint or a blur isn\'t chased', blip.every(v => Math.abs(v) < 0.05));
  const hole = ride(t, t.map((_, i) => (i > 8 && i < 12 ? NaN : i < 10 ? 0 : 1))); check('gone for a moment: no NaN, no jump to nothing', hole.every(Number.isFinite)); check('never more than a stop', ride(t, t.map((_, i) => (i < 12 ? 4 : -4))).every(v => Math.abs(v) <= 1)); const y = overTime([0, 1, 2], [0, 1, 0], [0, 0.5, 1, 1.5, 2, 9]); check('between looks: smooth, held at the ends', y[2] > 0.7 && Math.abs(y[1] - 0.5) < 0.05 && y[5] === 0, [...y].map(v => v.toFixed(2)).join(' ')); }
// when evening out helps
{ const a = [0, 0.5, 1, 1.4, 1, 0.5, 0], inv = a.map(v => -v); check('the exposure moved, and the spider with it: yes', evenHelps(a, a, inv, 1.4)); check('only something in the background changed: no', !evenHelps(a.map(() => 0), a, inv, 1.4)); check('it would unsettle the picture: no', !evenHelps(a, a.map(() => 0), inv, 1.4)); check('hardly any swing: no', !evenHelps(a, a, inv, 0.2)); check('no far comparisons to be sure by: no', !evenHelps(a, a, inv, 1.4, 0.05)); }
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
