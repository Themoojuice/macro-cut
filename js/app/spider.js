// MacroCut: Light the spider (Look tab, Light section). One button for the whole clip: find the spider (js/subject.js, a
// small network that runs on the phone), keep it at one brightness as the light changes, then set the light for it alone.
//   1. measure the clip if that hasn't been done (camera movement and exposure; js/app/controls.js analyse)
//   2. look at a couple of frames a second, more where the spider jumps
//   3. Even out brightness, if that steadies the spider without unsettling the rest; what still drifts on the spider is
//      followed by its own light (js/app/base.js lightShift)
//   4. the Light sliders, a lift for the spider and a dim for everything else (js/light.js autoLight, with spots)
// If it took in more than the spider, one tap on it puts the whole clip right.
// Part of the app; js/app.js runs every part's init() in order. js/app/lighttools.js makes the room (#autoLightRow).
import { decodeRange } from '../media.js';
import { Renderer } from '../gpu.js';
import { frameInfo } from '../engine.js';
import { frameAt, invert } from '../core.js';
import { exposureSwing } from '../expo.js';
import { AUTO_KEYS, autoLight } from '../light.js';
import { adjFor, baseOf } from '../look.js';
import { evenHelps, finder, followTap, grid, gridSize, levelOf, lookGap, looksBetween, looksFor, lookSize, remember, ride, small, steppingStones, vote } from '../subject.js';
import { $, EVEN_OFF, LOST_ACCESS, PER_STOP, SPOT_OFF, camAt, currentIndex, currentM, draw, evenShift, evenUsable, exposureFit, finding, hideToast, hueShift, lostAccess, onCurve, onDrawn, persist, planDirty, recompute, requestDraw, responseF, spiderLevels, srcAspect, state, toast, trackNow, view } from './base.js';
import { keepAwake, parkVideo, pause, seek } from './clip.js';
import { analyse, onSync } from './controls.js';
import { readFrames, runAutoLight, syncEven } from './lighttools.js';
import { lookChanged, setAdj } from './lookpanel.js';

let job = null, picking = false, stripFor = null;   // job: { ac, quiet, onProgress }
const RANGE = 1.5;   // the two sliders: −100…100 = this many stops either way
const stopped = () => Object.assign(new Error('stopped'), { name: 'AbortError' });
const check = sig => { if (sig.aborted) throw stopped(); };

// ───────────── looking ─────────────
// Small pictures of these frames as filmed; got(frame, RGBA) as each one is read. Frames after the same key frame are
// decoded in one go.
async function readLooks(list, W, H, sig, got) {
  const c = state.clip, T = c.times, keys = c.samples.filter(s => s.key).map(s => s.ts), groups = [];
  let kPrev = null; for (const i of list) { const us = Math.round(T[i] * 1e6); let k = keys[0]; for (const x of keys) if (x <= us && x > k) k = x; if (k === kPrev) groups[groups.length - 1].push(i); else groups.push([i]); kPrev = k; }
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const R = new Renderer(cv), gl = R.gl, by = new Map(list.map(i => [Math.round(T[i] * 1e6), i])), buf = new Uint8Array(W * H * 4), k = Math.min(1, srcAspect() * H / W); R.setSize(W, H);
  try {
    for (const g of groups) {
      check(sig); const stop = new AbortController(), off = () => stop.abort(), left = new Set(g); sig.addEventListener('abort', off);
      try {
        await decodeRange(c, { fromUs: Math.round(T[g[0]] * 1e6), toUs: Math.round(T[g[g.length - 1]] * 1e6), signal: stop.signal, onFrame: f => {
          const i = by.get(f.timestamp);
          if (left.has(i)) {
            R.upload(f, frameInfo(c, f), true, null); R.render([k, 0, 0, 0], null, { raw: true });
            gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
            const px = new Uint8Array(buf.length), row = 4 * W; for (let y = 0; y < H; y++) px.set(buf.subarray(row * (H - 1 - y), row * (H - y)), row * y);   // (read back bottom row first)
            left.delete(i); got(i, px);
          }
          f.close(); if (!left.size) stop.abort();   // the rest of this group of frames isn't needed
        } });
      } finally { sig.removeEventListener('abort', off); }
    }
    check(sig);
  } finally { R.dispose(); }
}
// Look at these frames and add them to a finding (or start one): a new one, the old one stays as it is (undo).
// note(done, of) as it goes. The threads and their memory go again at the end.
async function look(frames, F, sig, note, more = Math.max(12, frames.length >> 2)) {
  const [W, H] = lookSize(srcAspect()), [w, h] = gridSize(srcAspect(), 160), at = new Map(F ? F.i.map((i, k) => [i, [F.px[k], F.net[k]]]) : []);
  const cores = navigator.hardwareConcurrency || 2, mem = navigator.deviceMemory || 4;
  const net = await finder(cores >= 6 && mem >= 6 ? 2 : 1), off = () => net.close(); sig.addEventListener('abort', off);
  const build = rough => { const i = [...at.keys()].sort((a, b) => a - b); return retrace({ w, h, i, px: i.map(k => at.get(k)[0]), net: i.map(k => at.get(k)[1]), taps: F ? F.taps : [], every: F ? F.every : 0 }, rough); };
  let done = 0, of = 0, out = null;
  try {
    check(sig);
    for (let round = 0; round < 3; round++) {
      const list = (round ? looksBetween(trackNow(out), out.i, state.clip.times, Math.min(8, more)) : frames).filter(i => !at.has(i)); if (round) more -= list.length;
      if (list.length) {
        of += list.length; note(done, of, null); const waits = [];
        await readLooks(list, W, H, sig, (i, px) => { const q = net.find(px, W, H).then(m => { const s = small(px, m, W, H, w, h); at.set(i, [s.px, s.net]); note(++done, of, s, w, h); }); q.catch(() => {}); waits.push(q); });
        await Promise.all(waits); check(sig);
      }
      const last = !more || (round && !list.length) || round === 2; out = await build(!last); if (last) break;
    }
    return out;
  } catch (e) { if (sig.aborted) throw stopped(); throw e; }
  finally { sig.removeEventListener('abort', off); net.close(); }
}
// Which part of what the network picked is the spider (after taps), and how bright it is in each look
let rested = 0; const breathe = async () => { if (performance.now() - rested > 60) { await new Promise(r => setTimeout(r, 0)); rested = performance.now(); if (job && job.ac.signal.aborted) throw stopped(); } };
const opened = new WeakMap();
function gridsOf(F) { let G = opened.get(F.px); if (!G) { G = F.px.map((p, k) => grid(p, F.net[k], F.w, F.h)); opened.set(F.px, G); } return G; }
// rough: before the vote, to see where more looks are needed
async function retrace(F, rough = false) {
  const G = gridsOf(F), T = state.clip.times;
  const cams = F.i.map(camAt); let M = G.map(g => g.m);
  if (F.taps.length) {
    const at = F.taps.map(q => T[q.i]), used = F.i.map(i => at.reduce((b, t, j) => (Math.abs(t - T[i]) < Math.abs(at[b] - T[i]) ? j : b), 0));
    const each = F.taps.map((q, j) => (used.includes(j) ? followTap(G, cams, { k: F.i.indexOf(q.i), x: q.x, y: q.y }) : null));   // (every look goes by the tap nearest to it)
    M = F.i.map((_, k) => each[used[k]][k]);
  }
  const at = F.i.map((i, k) => ({ t: T[i], C: cams[k] })); if (!rough) { if (job && !job.quiet) $('lightNote').textContent = 'Following it through the clip…'; M = await vote(G, M, at, breathe); }
  F.raw = remember(G, M, at, { sure: F.taps.map(q => F.i.indexOf(q.i)) }).map(m => Uint8Array.from(m, v => Math.round(255 * Math.min(1, v))));
  const track = trackNow(F); F.v = G.map((g, k) => levelOf(g.V, Float32Array.from(track.m[k], v => v / 255)));
  return F;
}
// Between the looks (see steppingStones): frames half way are read, small, and kept while the clip is open. F as retrace left it.
async function between(F, sig, park) {
  const T = state.clip.times, has = k => F.v[k] === F.v[k], list = [], mids = state.mids = state.mids || new Map();
  for (let k = 0; k < F.i.length - 1; k++) { const a = F.i[k], b = F.i[k + 1], gap = T[b] - T[a]; if (gap < 0.2 || gap > 2.5 || !(has(k) || has(k + 1))) continue; for (const u of gap > 0.9 ? [1 / 3, 2 / 3] : [1 / 2]) list.push(Math.round(a + (b - a) * u)); }
  const M = F.raw.map(m => Float32Array.from(m, v => v / 255)), at = F.i.map(i => ({ t: T[i], C: camAt(i) })), G = gridsOf(F), none = new Uint8Array(F.w * F.h), stones = [], W = 2 * F.w, H = 2 * F.h; let todo = list;
  // where a stone is far off the line (the phone jerked, the spider jumped), again half way either side of it
  for (let round = 0; round < 3 && todo.length; round++) {
    const need = todo.filter(i => !mids.has(i)).sort((a, b) => a - b), line = trackNow({ ...F, stones }), more = new Set();
    if (need.length) {
      if (!job.quiet) { $('lightNote').textContent = 'Following it between the pictures…'; bar(0); } await park(); let n = 0;
      await readLooks(need, W, H, sig, (i, px) => { mids.set(i, small(px, null, W, H, F.w, F.h).px); if (!job.quiet) bar(++n / need.length); });
    }
    const got = [], known = [...F.i, ...stones.map(q => q.i), ...todo].sort((a, b) => a - b);
    for (const i of todo) {
      if (!mids.has(i)) continue; const q = steppingStones(line, G, M, at, [{ t: T[i], C: camAt(i), g: grid(mids.get(i), none, F.w, F.h) }])[0]; await breathe(); if (!q) continue;
      got.push({ i, m: Uint8Array.from(q.m, v => Math.round(255 * Math.min(1, v))) }); if (q.off < 2.5) continue;
      const k = known.indexOf(i); for (const j of [known[k - 1], known[k + 1]]) if (j != null && Math.abs(j - i) >= 3 && more.size < 24) more.add(Math.round((i + j) / 2));
    }
    stones.push(...got); stones.sort((a, b) => a.i - b.i); todo = [...more].filter(i => !known.includes(i));
  }
  return { ...F, stones };
}
const seen = F => F.v.filter(v => v === v).length;
// How bright the whole picture is in each look, stops
const picLevels = F => { const R = responseF(); return F.px.map(p => { const v = new Uint8Array(p.length / 4); for (let i = 0; i < v.length; i++) v[i] = p[4 * i + 3]; v.sort(); return [0.2, 0.35, 0.5, 0.65, 0.8].reduce((a, q) => a + onCurve(R, v[Math.floor(q * v.length)]), 0) / 5 / PER_STOP; }); };
// Kept parts that no look is near (the clip was trimmed differently then), seconds
function unseen(F) {
  let s = 0; const T = state.clip.times, far = Math.max(1.5, 1.3 * (F.every || 0.5));
  for (const g of state.segments) for (let t = g.start + 0.25; t < g.end; t += 0.5) if (!F.i.some(i => Math.abs(T[i] - t) < far)) s += 0.5;
  return s;
}

// ───────────── the light ─────────────
// From a finding: Even out or not, the ride, the sliders and the spider's own light. Resolves { spider, res }; nothing has
// changed if it throws.
async function settle(F, sig) {
  const was = { spot: state.spot, even: state.even, scope: state.scope }, key = state.key, S = state.spot;
  let tr = S.tr; if (finding() !== F) { tr = Math.max(0, ...state.tracks.keys()) + 1; state.tracks.set(tr, F); for (const k of [...state.tracks.keys()].slice(0, -12)) state.tracks.delete(k); }
  try {
    state.scope = 'all'; state.spot = { ...SPOT_OFF, on: true, tr, ev: S.ev };
    // Even out brightness: ours to decide unless it was set by hand
    if (evenUsable() && !state.segments.some(s => s.even) && (!state.even.on || S.ev)) {
      state.even = { ...EVEN_OFF, on: true }; const ev = evenShift(), fit = exposureFit(), mask = Uint8Array.from(state.clip.times, t => (state.segments.some(s => t >= s.start - 1e-4 && t <= s.end + 1e-4) ? 1 : 0)), sw = exposureSwing(fit.E, state.clip.times, mask);
      const on = evenHelps(spiderLevels(F, null), picLevels(F), F.i.map(i => (ev.on[i] ? ev.shift[i] / PER_STOP : 0)), Math.max(sw.range, sw.jump), fit.sure);
      if (!on) state.even = { ...EVEN_OFF }; state.spot.ev = on;
    }
    const L0 = state.look.off ? { preset: null, adj: {} } : state.look, frames = await readFrames(9, true); if (sig.aborted || state.key !== key) throw stopped();
    const res = frames.length ? autoLight(frames, L0) : null, lit = frames.some(f => f.spot);
    if (!res) throw new Error('the picture is almost black');
    if (state.look.off) state.look = { preset: null, off: false, adj: {} };
    for (const L of [state.look, ...state.segments.map(s => s.look).filter(L => L && !L.off)]) for (const k of AUTO_KEYS) setAdj(L, k, L === state.look ? res.adj[k] || 0 : adjFor(k, baseOf(L)[k], res.values[k]));
    if (lit) Object.assign(state.spot, { lift: res.lift, dim: res.dim, top: res.top }); else state.spot.on = false;
    return { spider: lit, res };
  } catch (e) { if (state.key === key) { state.spot = was.spot; state.even = was.even; } throw e; }
  finally { state.scope = was.scope; }
}

// ── the card while it works: what it has found so far, and Stop ──
function card(title, note = '') { $('lightBusy').style.display = 'flex'; $('lightTitle').textContent = title; $('lightNote').textContent = note; }
const bar = p => { $('lightBar').style.width = `${Math.round(100 * Math.max(0, Math.min(1, p)))}%`; };
// The picture small: what's lit in colour, the rest grey and dark
function thumb(px, m, w, h, cv = document.createElement('canvas')) {
  cv.width = w; cv.height = h; const g = cv.getContext('2d'), d = g.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { const t = Math.min(1, Math.max(0, (m[i] / 255 - 0.15) / 0.45)), y = 0.45 * (px[4 * i] + px[4 * i + 1] + px[4 * i + 2]) / 3; for (let q = 0; q < 3; q++) d.data[4 * i + q] = y + (px[4 * i + q] - y) * t; d.data[4 * i + 3] = 255; }
  g.putImageData(d, 0, 0); return cv;
}
// f(signal) with everything else out of reach; undefined when it was stopped
async function run(f, opt = {}) {
  if (job) return; const ac = new AbortController(), key = state.key; job = { ac, quiet: !!opt.quiet, say: opt.say || (() => {}) }; stopPick(); pause(); state.showSpot = 0;
  const awake = await keepAwake(); let resume = null; $('lightStrip').innerHTML = ''; bar(0);
  const park = async () => { if (!resume) resume = await parkVideo(); };
  try { return await f(ac.signal, park); }
  catch (e) { if (ac.signal.aborted || e.name === 'AbortError') { if (!opt.quiet && state.key === key) toast('Stopped. Nothing was changed.', 2000); return undefined; } throw e; }
  finally { const after = job.after; $('lightTitle').textContent = after ? 'Ready…' : ''; if (resume) await resume(); $('lightBusy').style.display = 'none'; awake(); job = null; if (state.clip) { syncSpot(); syncEven(); draw(); if (after) after(); } }
}
function stopLight() { if (job) { job.ac.abort(); if (state.analysing) state.analysing.abort(); } }

// Measured, for the camera's movement and the exposure (once per clip)
async function measured(sig) {
  if (state.analysis && state.analysis.ev) return true;
  if (!job.quiet) card('Measuring the clip first…', 'How the camera moved and the exposure changed. Only needed once per clip.');
  const tick = setInterval(() => { bar(state.progress || 0); job && job.say('measure', state.progress || 0); }, 200);
  try { while (state.analysing) { check(sig); await new Promise(r => setTimeout(r, 150)); } if (!(state.analysis && state.analysis.ev)) await analyse(); } finally { clearInterval(tick); }
  hideToast(); check(sig); return !!state.analysis;   // (without the exposure it still works, without the camera it doesn't)
}
const progressNote = (done, of, s, w, h) => {
  job.say('look', of ? done / of : 0); if (job.quiet) return;
  $('lightNote').textContent = `Picture ${Math.min(of, done + 1)} of ${of}. It all happens on your phone.`; bar(done / of);
  if (s) { const c = $('lightStrip'); c.append(thumb(s.px, s.net, w, h)); c.scrollLeft = 1e6; }
};
const words = v => `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
function flash() {
  clearTimeout(flash.t); state.showSpot = 1; requestDraw(); const t0 = performance.now();
  const step = () => { const s = (performance.now() - t0) / 1000; if (picking) return; state.showSpot = s < 1.5 ? 1 : Math.max(0, 1 - (s - 1.5) / 0.5); requestDraw(); if (state.showSpot > 0) flash.t = setTimeout(step, s < 1.5 ? 200 : 33); };
  step();
}
// Everything in place: into the edit (one undo step), shown, said
function shown(out, F, quiet) {
  lookChanged(); syncSpot(); syncEven(); persist(); if (!quiet) job.after = () => tell(out, F);   // (once the preview is back)
}
function tell(out, F) {
  const S = state.spot, n = seen(F), said = [];
  if (Math.abs(S.lift) >= 0.05) said.push(`spider ${words(S.lift)} stops`); if (S.dim <= -0.05) said.push(`background ${words(S.dim)}`); if (S.ev) said.push('brightness evened out'); const hue = hueShift(F); if (S.hue && hue && hue.most > 0.08) said.push('colours held steady');
  if (state.tab === 'tab-look') requestAnimationFrame(() => $('spotBox').scrollIntoView({ block: 'start', behavior: 'smooth' }));   // what it found, and 🎯, in view
  if (!out.spider) { toast('Couldn\'t make out a spider, so the light is set for the whole picture. If it\'s there, tap 🎯 below, then the spider.', 6000); return; }
  if (currentIndex() !== undefined && !F.v.some((v, k) => v === v && Math.abs(state.clip.times[F.i[k]] - state.mediaTime) < 1)) { const k = F.v.findIndex(v => v === v); if (k >= 0) seek(state.clip.times[F.i[k]]); }   // it's not in this frame: go to where it is
  flash(); toast(`🕷 Lit${n < F.v.length * 0.9 ? ' where it\'s in the picture' : ''}${said.length ? `: ${said.join(', ')}` : ': it was well lit already'}. Is more than the spider in colour? Tap 🎯 below, then the spider.`, 6500);
}

// The button. opt (the queue, js/app/batch.js): { quiet, say(stage, share) }. Resolves { ok, spider } or { ok: false, error }.
async function lightSpider(opt = {}) {
  if (!state.clip) return { ok: false }; if (job) { stopLight(); return { ok: false }; }
  let failed = null;
  const out = await run(async (sig, park) => {
    if (!await measured(sig)) { failed = 'Couldn\'t measure this clip'; return null; }
    if (planDirty) recompute();
    const c = state.clip; let F = finding();
    if (!F || unseen(F) >= 1 || opt.fresh) {
      if (!opt.quiet) card('Looking for the spider…');
      await park(); const total = state.segments.reduce((a, s) => a + s.end - s.start, 0), every = lookGap(total), old = opt.fresh ? [] : F ? F.taps : [];
      const frames = [...new Set([...looksFor(state.segments, c.times, c.samples.filter(s => s.key).map(s => s.ts / 1e6)), ...old.map(q => q.i)])].sort((a, b) => a - b);
      try { F = await between(await look(frames, { i: [], px: [], net: [], taps: old, every }, sig, progressNote), sig, park); }
      catch (e) { if (e.name === 'AbortError' || lostAccess(e)) throw e; console.error(e); failed = `finder: ${e.message || e}`; return null; }
    }
    if (!opt.quiet) card('Setting the light…'); bar(1); job.say('light', 1);
    const r = await settle(F, sig); shown(r, F, opt.quiet); return r;
  }, opt).catch(e => { console.error(e); failed = lostAccess(e) ? LOST_ACCESS : e.message || String(e); return null; });
  if (out) return { ok: true, spider: out.spider };
  if (failed && failed.startsWith('finder:')) {   // this browser can't run it: the ordinary Auto light does its best
    const ok = await runAutoLight(); if (!opt.quiet) toast(`The spider finder couldn't run here (${failed.slice(8)}), so this is the ordinary Auto light.`, 6000);
    return { ok: !!ok, spider: false, error: ok ? null : 'Too dark to judge the light' };
  }
  if (failed && !opt.quiet) toast(failed === LOST_ACCESS ? failed : `Couldn't set the light: ${failed}`, 5000);
  return { ok: false, error: failed };
}

// ───────────── tapping the spider ─────────────
function startPick(at = null) {
  if (!finding() || job) return; pause(); clearTimeout(flash.t); picking = true; state.compare = false; state.showSpot = 1;
  if (at != null) seek(at); view.classList.add('picking'); syncSpot(); requestDraw(); toast('Tap the spider. What\'s lit is in colour; go to any moment where it\'s wrong first.', 0);
}
function stopPick(quiet = false) { if (!picking) return; picking = false; state.showSpot = 0; view.classList.remove('picking'); if (!quiet) hideToast(); syncSpot(); requestDraw(); }
async function tapped(e) {
  const r = view.getBoundingClientRect(), Ao = r.width / r.height, x = ((e.clientX - r.left) / r.width - 0.5) * Ao, y = (e.clientY - r.top) / r.height - 0.5, M = currentM(), i = currentIndex(), A = srcAspect();
  const u = (M[0] * x - M[1] * y + M[2]) / A + 0.5, v = M[1] * x + M[0] * y + M[3] + 0.5; if (u < 0 || v < 0 || u > 1 || v > 1) return toast('That\'s outside the filmed picture', 1500);
  let F = finding(), failed = null; stopPick();
  const out = await run(async (sig, park) => {
    card('Following the spider…'); if (!F.i.includes(i)) { card('Having a closer look…'); await park(); F = await look([i], F, sig, progressNote, 0); }
    // a tap close in time to an earlier one replaces it
    const T = state.clip.times, taps = [...F.taps.filter(q => Math.abs(T[q.i] - T[i]) > 0.6), { i, x: u * F.w - 0.5, y: v * F.h - 0.5 }].sort((a, b) => a.i - b.i);
    F = await between(await retrace({ ...F, taps, stones: null }), sig, park); card('Setting the light…'); bar(1);
    const q = await settle(F, sig); shown(q, F); return q;
  }).catch(err => { console.error(err); failed = lostAccess(err) ? LOST_ACCESS : `Couldn't use that tap: ${err.message || err}`; return null; });
  if (!out && failed) toast(failed, 5000);
}

// ───────────── the controls ─────────────
function drawStrip(F) {
  const T = trackNow(F); if (stripFor === T) return; stripFor = T; const box = $('spotStrip'); box.innerHTML = '';
  F.i.forEach((i, k) => { const cv = thumb(F.px[k], T.m[T.look[k]], F.w, F.h); cv.title = 'Wrong here? Tap this picture'; cv.onclick = () => startPick(state.clip.times[i]); cv.dataset.k = k; box.append(cv); });
}
function syncSpot() {
  if (!$('spotBox')) return; const F = state.clip ? finding() : null, S = state.spot, on = !!F && S.on; $('spotBox').style.display = F ? '' : 'none';
  $('btnSpider').textContent = '🕷 Light the spider'; if (!F) { stripFor = null; return; }
  drawStrip(F); $('spotOn').checked = on; $('spotMore').style.display = on ? '' : 'none';
  for (const [id, k] of [['spotLift', 'lift'], ['spotDim', 'dim']]) { const v = Math.round(100 * S[k] / RANGE); $(id).value = v; $('v-' + id).textContent = v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0'; }
  const T = state.clip.times, r = on ? ride(F.i.map(i => T[i]), spiderLevels(F, evenShift())) : [], most = r.reduce((a, x) => Math.max(a, Math.abs(x)), 0);
  $('spotRideRow').style.display = most > 0.1 ? '' : 'none'; $('spotRide').checked = S.ride; $('spotHueRow').style.display = on && hueShift(F) ? '' : 'none'; $('spotHue').checked = S.hue;
  $('btnSpotTap').classList.toggle('active', picking); $('btnSpotTap').textContent = picking ? '✕ Cancel' : '🎯 Tap the spider'; $('btnSpotShow').classList.toggle('active', !picking && state.showSpot === 1 && state.showOn); $('btnSpotAgain').style.display = F.taps.length ? '' : 'none';
  const n = seen(F), gone = unseen(F);
  $('spotInfo').innerHTML = gone >= 1 ? '<b>You\'ve kept more of the clip since.</b> Tap Light the spider again to look at the rest.' : !n ? 'No spider found. If it\'s there, go to a moment where it\'s clear, tap 🎯 and then the spider.' : `Found in ${n === F.v.length ? `all ${n}` : `${n} of ${F.v.length}`} pictures. In colour = lit. ${F.taps.length ? 'Following the spider you tapped.' : 'More than the spider? Tap a picture where it\'s wrong, then tap the spider: that puts the whole clip right.'}`;
}
let hereK = -1;
function here() {   // the picture nearest the playhead gets a ring
  const F = state.clip && state.tab === 'tab-look' ? finding() : null; if (!F || stripFor == null) return; const T = state.clip.times, t = state.mediaTime; let k = 0; F.i.forEach((i, j) => { if (Math.abs(T[i] - t) < Math.abs(T[F.i[k]] - t)) k = j; });
  const c = $('spotStrip').children; if (c[k] && !c[k].classList.contains('here')) { if (c[hereK]) c[hereK].classList.remove('here'); for (const q of $('spotStrip').querySelectorAll('.here')) q.classList.remove('here'); c[k].classList.add('here'); hereK = k; }
}
function initSpider() {
  const row = $('autoLightRow'), b = document.createElement('button'); b.className = 'btn-primary'; b.id = 'btnSpider'; b.type = 'button'; b.textContent = '🕷 Light the spider'; b.onclick = () => lightSpider(); row.before(b);
  const box = document.createElement('div'); box.id = 'spotBox'; box.style.display = 'none'; b.after(box);
  box.innerHTML = `<div class="spot-strip" id="spotStrip"></div>
    <div class="pill-group"><button class="pill-btn" id="btnSpotTap" type="button">🎯 Tap the spider</button><button class="pill-btn" id="btnSpotShow" type="button">👁 What's lit</button><button class="pill-btn" id="btnSpotAgain" type="button">↺ Forget taps</button></div><div class="hint" id="spotInfo"></div>
    <label class="toggle"><input type="checkbox" id="spotOn" /> Light on the spider <span class="whole">whole clip</span></label>
    <div id="spotMore"><div class="control-row"><div class="control-label">Spider <b id="v-spotLift"></b></div><input type="range" id="spotLift" min="-100" max="100" step="1" aria-label="Light on the spider" /></div>
    <div class="control-row"><div class="control-label">Background <b id="v-spotDim"></b></div><input type="range" id="spotDim" min="-100" max="100" step="1" aria-label="Light on everything else" /></div>
    <label class="toggle" id="spotRideRow"><input type="checkbox" id="spotRide" /> Follow changing light on it</label>
    <label class="toggle" id="spotHueRow"><input type="checkbox" id="spotHue" /> Hold the colours (the phone's white balance drifts)</label></div>`;
  const set = change => { state.spot = { ...state.spot, ...change }; persist(); syncSpot(); requestDraw(); };
  for (const [id, k] of [['spotLift', 'lift'], ['spotDim', 'dim']]) { $(id).addEventListener('input', e => set({ [k]: e.target.value / 100 * RANGE })); $(id).addEventListener('dblclick', () => set({ [k]: 0 })); }
  $('spotOn').onchange = e => set({ on: e.target.checked }); $('spotRide').onchange = e => set({ ride: e.target.checked }); $('spotHue').onchange = e => set({ hue: e.target.checked });
  $('btnSpotTap').onclick = () => (picking ? stopPick() : startPick());
  $('btnSpotShow').onclick = () => { stopPick(); clearTimeout(flash.t); state.showOn = !(state.showSpot === 1 && state.showOn); state.showSpot = state.showOn ? 1 : 0; syncSpot(); requestDraw(); };
  $('btnSpotAgain').onclick = async () => { const F = finding(); let bad = null; await run(async (sig, park) => { card('Following the spider…'); const N = await between(await retrace({ ...F, taps: [], stones: null }), sig, park); card('Setting the light…'); bar(1); shown(await settle(N, sig), N); }).catch(e => { bad = e; }); if (bad) toast(`Couldn't: ${bad.message}`, 4000); };
  $('btnLightStop').onclick = stopLight;
  view.addEventListener('pointerdown', e => { if (picking && state.tab === 'tab-look') { e.stopImmediatePropagation(); tapped(e); } }, true);
  onSync(syncSpot); onDrawn(here); syncSpot();
}

export { initSpider, lightSpider, stopLight, stopPick, syncSpot };
