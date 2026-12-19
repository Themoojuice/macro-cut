// Flicker stripes (js/band.js), every frame once (core.js conformRate / conformSegments + engine buildTimeline) and
// steadying on a black background (core.js glowCameras + computeStabilisation free). Synthetic, ~10 s.
// usage: node test/band.test.mjs
import { BandProbe, fitBands, hAt, bandUniforms, bandToJSON, bandFromJSON, darkBackground } from '../js/band.js';
import { conformRate, conformSegments, glowCameras, computeStabilisation, apply } from '../js/core.js';

let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };

// ── a textured scene drifting about, filmed by a rolling shutter under a flickering light ──
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function makeScene(W, H, seed = 3) {
  const r = rng(seed), S = new Float32Array(W * H);
  // smooth blobs + fine texture, 40…220
  const blobs = Array.from({ length: 60 }, () => [r() * W, r() * H, 6 + r() * 30, r() * 2 - 1]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0; for (const [bx, by, br, a] of blobs) v += a * Math.exp(-((x - bx) ** 2 + (y - by) ** 2) / (2 * br * br));
    S[y * W + x] = 130 + 60 * Math.tanh(v) + 8 * (r() - 0.5);
  }
  return S;
}
function sample(S, W, H, x, y) {
  x = Math.max(0, Math.min(W - 1.001, x)); y = Math.max(0, Math.min(H - 1.001, y));
  const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, i = yi * W + xi;
  return (S[i] * (1 - fx) + S[i + 1] * fx) * (1 - fy) + (S[i + W] * (1 - fx) + S[i + W + 1] * fx) * fy;
}
// truth: h(u, t) = a(t) cos(2π(F u + ν t)) + a2 cos(4π(F u + ν t) + 0.7), a(t) with an exposure step half-way
const TRUE = { F: 3.3, nu: 4.5, a1: 0.035, a2: 0.012 };
const amp = t => (t < 5 ? 1 : 0.7);
const hTrue = (u, t) => amp(t) * (TRUE.a1 * Math.cos(2 * Math.PI * (TRUE.F * u + TRUE.nu * t + 0.05 * Math.sin(0.3 * t))) + TRUE.a2 * Math.cos(4 * Math.PI * (TRUE.F * u + TRUE.nu * t + 0.05 * Math.sin(0.3 * t)) + 0.7));

// a clip of N frames: the scene moves (world → frame shift), stripes along the sensor's rows (q quarter turns)
function film({ N = 300, W = 320, H = 180, q = 0, stripes = true, fps = 30.003 }) {
  const BW = W + 120, BH = H + 120, S = makeScene(BW, BH), times = Float64Array.from({ length: N }, (_, k) => 0.012 + k / fps);
  const r = rng(11); let px = 0, py = 0, vx = 0, vy = 0;
  const frames = [], cams = [];
  for (let k = 0; k < N; k++) {
    vx = 0.9 * vx + (r() - 0.5) * 2.2; vy = 0.9 * vy + (r() - 0.5) * 2.2; px = Math.max(-50, Math.min(50, px + vx)); py = Math.max(-50, Math.min(50, py + vy));
    const g = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = sample(S, BW, BH, x + 60 + px, y + 60 + py);
      if (stripes) { const u = [(y + 0.5) / H, 1 - (x + 0.5) / W, 1 - (y + 0.5) / H, (x + 0.5) / W][q]; v = (v + 1) * Math.exp(hTrue(u, times[k])) - 1; }
      g[y * W + x] = Math.max(0, Math.min(255, Math.round(v + (r() - 0.5) * 2)));
    }
    frames.push(g);
    // the tracker's camera: frame point (height units, centred) → world: a frame pixel shows world pixel x + px
    cams.push([1, 0, px / H, py / H]);
  }
  return { frames, cams, times, W, H };
}
function probeAll(clip, q, correct = null) {
  const P = new BandProbe(clip.W, clip.H, q), store = [];
  clip.frames.forEach((g0, k) => {
    let g = g0;
    if (correct) {   // the GPU's correction, on the 8-bit frame
      const db = bandUniforms(correct, clip.times[k], 0, 1); g = new Uint8Array(g0.length);
      for (let y = 0; y < clip.H; y++) for (let x = 0; x < clip.W; x++) {
        const i = y * clip.W + x, u = [(y + 0.5) / clip.H, 1 - (x + 0.5) / clip.W, 1 - (y + 0.5) / clip.H, (x + 0.5) / clip.W][db.q];
        let h = 0; for (let m = 0; m < db.M; m++) { const th = 2 * Math.PI * (m + 1) * (db.F * u + db.ph); h += db.c[2 * m] * Math.cos(th) - db.c[2 * m + 1] * Math.sin(th); }
        const L = g0[i] / 255 * 15, i0 = Math.min(14, Math.floor(L)), s = db.tone[i0] + (db.tone[i0 + 1] - db.tone[i0]) * (L - i0);
        g[i] = Math.max(0, Math.min(255, Math.round((g0[i] + 1) * Math.exp(-s * h) - 1)));
      }
    }
    const r = P.push(g, clip.cams[k], true);
    store[k] = r.prof ? { prof: r.prof, shift: r.shift } : null;
  });
  return { P, store };
}

// 1. stripes found and measured
const t0 = Date.now();
const clip = film({});
const { P, store } = probeAll(clip, 0);
const m = fitBands(store, clip.times, { n: P.n, nb: P.nb, q: 0 });
check('stripes found', m.found, `peak ${m.peak && m.peak.toFixed(0)}`);
check('spacing within 2%', Math.abs(m.F - TRUE.F) / TRUE.F < 0.02, `F ${m.F.toFixed(3)} (true ${TRUE.F})`);
check('drift within 1%', Math.abs(m.nu - TRUE.nu) / TRUE.nu < 0.01, `ν ${m.nu.toFixed(3)} Hz (true ${TRUE.nu})`);
check('depth within 20%', Math.abs(m.depth - 0.85 * TRUE.a1) / (0.85 * TRUE.a1) < 0.2, `depth ${m.depth.toFixed(4)} (true ≈ ${(0.85 * TRUE.a1).toFixed(4)})`);
// the fitted field against the truth (rows, every 10th frame)
let se = 0, st = 0;
for (let k = 5; k < clip.times.length - 5; k += 10) for (let r = 0; r < 50; r++) { const u = (r + 0.5) / 50, a = hTrue(u, clip.times[k]), b = hAt(m, u, clip.times[k]); se += (a - b) ** 2; st += a * a; }
check('stripe field matches the truth (≥ 90% of it)', 1 - se / st > 0.9, `explained ${(100 * (1 - se / st)).toFixed(1)}%`);
// 2. correcting the frames leaves (almost) nothing to find
const after = probeAll(clip, 0, m);
const m2 = fitBands(after.store, clip.times, { n: P.n, nb: P.nb, q: 0, minPeak: 0, minDepth: 0 });
check('after correction ≤ 15% of the stripes left', m2.depth < 0.15 * m.depth, `left ${m2.depth.toFixed(4)} of ${m.depth.toFixed(4)}`);
// 3. no stripes: nothing found
const clean = film({ stripes: false });
const c0 = probeAll(clean, 0);
const mc = fitBands(c0.store, clean.times, { n: c0.P.n, nb: c0.P.nb, q: 0 });
check('no stripes on a clean clip', !mc.found, `peak ${mc.peak && mc.peak.toFixed(1)} (${mc.why})`);
// 4. an upright (portrait) clip: stripes run sideways on screen; same wave along the sensor's rows
const up = film({ q: 1, W: 180, H: 320, N: 240 });
const pu = probeAll(up, 1);
const mu = fitBands(pu.store, up.times, { n: pu.P.n, nb: pu.P.nb, q: 1 });
check('upright clip: found, same spacing', mu.found && Math.abs(mu.F - TRUE.F) / TRUE.F < 0.03, `F ${mu.F && mu.F.toFixed(3)}`);
check('upright clip: correction is along x', bandUniforms(mu, 1, 0, 1).q === 1 && bandUniforms(mu, 1, 1, 1).q === 0);
// 5. saved and read back
const back = bandFromJSON(JSON.parse(JSON.stringify(bandToJSON(m))));
check('saves and reads back', Math.abs(hAt(back, 0.3, 2) - hAt(m, 0.3, 2)) < 1e-6);
console.log(`  (stripes: ${((Date.now() - t0) / 1000).toFixed(1)} s)`);

// 6. every frame once
check('0.8× of a 30.003 fps clip = 24 fps', conformRate(0.8, 30.003) === 24);
check('0.4× of 59.94 fps = 24 fps', conformRate(0.4, 59.94) === 24);
check('¾× of 30 fps matches nothing', conformRate(0.75, 30) === null);
{
  const N = 600, T = Float64Array.from({ length: N }, (_, k) => 0.0119 + k / 30.0032 + (k % 7 === 3 ? 0.0004 : 0));   // phone timing jitter
  const segs = conformSegments([{ start: 0, end: T[N - 1] + 1 / 30 }], 0.8, T, 24);
  check('slowed part marked every frame once', !!segs[0].conform && Math.abs(segs[0].speed - 0.8) < 0.002, `speed ${segs[0].speed.toFixed(5)}`);
  const { buildTimeline } = await import('../js/engine.js').catch(() => ({}));
  if (buildTimeline) {
    const tl = buildTimeline({ times: T }, segs, 0.8, 24, { interp: true });
    const inb = tl.ticks.filter(x => x[2] > 0).length, seq = tl.ticks.every((x, i) => x[0] === i);
    check('every source frame once, in order, none made up', tl.ticks.length === N && inb === 0 && seq, `${tl.ticks.length} frames, ${inb} in-betweens`);
    const plain = buildTimeline({ times: T }, [{ start: 0, end: T[N - 1] + 1 / 30, speed: 0.8 }], 0.8, 24, { interp: true });
    check('(without it, most frames would be made up)', plain.ticks.filter(x => x[2] > 0).length > N / 3);
  } else console.log('  (engine.js needs a browser; timeline check skipped)');
}

// 7. black background: follow the glow, no zoom-in, view stays within the drift limit
{
  const N = 400, times = Float64Array.from({ length: N }, (_, k) => k / 30);
  const cx = new Float32Array(N), cy = new Float32Array(N);
  for (let k = 0; k < N; k++) { cx[k] = 0.25 * Math.sin(2 * Math.PI * 0.5 * times[k]) + 0.02 * Math.sin(2 * Math.PI * 7 * times[k]); cy[k] = 0.12 * Math.sin(2 * Math.PI * 0.6 * times[k] + 1); }
  cx[50] = NaN; cy[50] = NaN;
  const C = glowCameras(cx, cy);
  check('glow cameras fill gaps', C && C[50].every(v => v === v));
  const base = { C, times, kept: null, sigma: 1.0, strength: 1, rotation: false, zoom: false, A: 16 / 9, Ao: 16 / 9, rot: 0, zoomUser: 1, panX: 0, panY: 0, maxCrop: 0.22 };
  const free = computeStabilisation({ ...base, mode: 'smooth', free: true });
  const boxed = computeStabilisation({ ...base, mode: 'smooth' });
  check('no zoom-in on a black background', Math.abs(free.Z - 1) < 1e-9, `zoom ${free.Z.toFixed(3)} (normal steadying: ${boxed.Z.toFixed(3)})`);
  let maxOff = 0, jolt = 0, joltRaw = 0, prev = null, prev2 = null;
  for (let k = 0; k < N; k++) {
    const Mk = free.M.subarray(4 * k, 4 * k + 4), s = apply(Mk, 0, 0);
    maxOff = Math.max(maxOff, Math.abs(s[0]) / (16 / 9), Math.abs(s[1]));
    // where the glow sits in the output
    const inv = [Mk[0], -Mk[1], 0, 0], d = [cx[k === 50 ? 49 : k] - Mk[2], cy[k === 50 ? 49 : k] - Mk[3]], o = apply(inv, d[0], d[1]);
    if (prev2) { jolt += (o[0] - 2 * prev[0] + prev2[0]) ** 2; }
    prev2 = prev; prev = o;
  }
  for (let k = 2; k < N; k++) if (k !== 50 && k !== 51 && k !== 52) joltRaw += (cx[k] - 2 * cx[k - 1] + cx[k - 2]) ** 2;
  check('view stays within 30% of where it was filmed', maxOff <= 0.3 + 1e-6, `max ${maxOff.toFixed(3)}`);
  check('glow much steadier than filmed', jolt < 0.25 * joltRaw, `jolt ${Math.sqrt(jolt / N).toExponential(2)} vs ${Math.sqrt(joltRaw / N).toExponential(2)}`);
  check('dark background detected', darkBackground({ dark: Float32Array.from({ length: 50 }, () => 0.8) }) && !darkBackground({ dark: Float32Array.from({ length: 50 }, () => 0.1) }));
}

console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
