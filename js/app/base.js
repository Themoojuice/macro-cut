// MacroCut: Shared state, small helpers, preview drawing and the edit plan (framing, looks, speeds per part).
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { Renderer } from '../gpu.js';
import { defaultLook, cloneLook, resolveLook } from '../look.js';
import { IDENT, computeStabilisation, frameAt, glowCameras, lookAt, placeReplays, replaySpeedAt, speedAt, segmentAt, withFreezes } from '../core.js';
import { debander, darkBackground } from '../band.js';
import { PER_STOP, PRIOR, blownSecs, exposureSwing, fitExposure, fromHdr, responseCurve, shiftTable, usualLevel } from '../expo.js';
import { buildTrack, holdColour, maskAt, overTime, ride } from '../subject.js';
import { shiftToWB } from '../match.js';
import { SOUND_DEFAULTS } from '../sound.js';
import { layoutSplit, updateStabChip, uploadVideo } from './clip.js';
import { drawMotionGraph, renderSegments } from './timeline.js';
import { speedSync, syncLookUI, updateSpeedInfo, updateStabStatus } from './controls.js';
import { scheduleSave } from './history.js';
import { syncEven } from './lighttools.js';

const $ = id => document.getElementById(id);
// The phone sometimes takes back read access to a picked clip: say how to get it back.
const LOST_ACCESS = 'MacroCut can\'t read the clip any more (the phone took back access). Tap 📂 and open the same clip again: your edit comes back.';
const lostAccess = e => !!e && (/NotReadable|NotFound/.test(e.name || '') || /could not be read|could not be found/i.test(e.message || ''));
let video, view;   // set in initBase()

// ───────────── state ─────────────
// at: the moment (clip time) whose brightness the rest is matched to; null = the usual level of the parts it covers
const EVEN_OFF = { on: false, strength: 1, at: null };
// light on the spider: lift on it, dim on everything else (stops), top: where its brightest tenth starts (linear light, js/light.js lampOn),
// ride: follow light that changes on it; hue: hold the colours where the phone's white balance drifts; tr: which finding of it (state.tracks) this goes with
const SPOT_OFF = { on: false, lift: 0, dim: 0, top: 1, ride: true, hue: true, tr: 0 };
const state = {
  clip: null, segments: [], sel: 0, freezes: [],   // freezes: [{ t: a frame's time, secs }]
  replays: [], replaying: null,   // slow-motion replays: [{ t: the moment's frame time, before, speed, deep }] (js/app/replay.js); the one the preview is showing now
  analysis: null, analysing: null,
  stab: { on: false, level: 'medium', maxCrop: 0.22, rotation: true, zoom: true, roiMode: 'all', roi: null, dark: null },
  deband: { on: null, strength: 1 },   // flicker stripes: on null = automatic (on when the measurement finds them)
  even: { ...EVEN_OFF },   // even out brightness (js/expo.js); a part can have its own (segments[k].even), like its own look
  spot: { ...SPOT_OFF }, tracks: new Map(),   // Light the spider (js/app/lighttools.js), always for the whole clip. tracks: where the spider is, by number (undo goes back to an earlier one)
  joins: false,   // soft joins (best bits): parts dissolve into each other, fade in and out, in the saved video
  frame: { aspect: 'native', rot: 0, quarter: 0, zoom: 1, panX: 0, panY: 0 },
  look: defaultLook(),
  speed: 1, scope: 'part', smoothSlow: true,
  exp: { res: 'source', fps: 'auto', audio: true, clean: false, focus: 'off', hevc: false, bbLen: 30 },
  sound: { ...SOUND_DEFAULTS }, soundPrefs: { voice: true, hiss: 'low', bangs: 'auto' },
  muted: false, playing: false, compare: false,
  fit: null,
  mediaTime: 0, plan: null, planRaw: null, previewInfo: null, tab: 'tab-trim',
};
// Plain-language strength levels → engine settings
const LEVELS = {
  mild: { mode: 'smooth', sigma: 0.35, maxCrop: 0.12, label: 'Mild', desc: 'Takes out the jitter and keeps your camera moves. Least zoom-in.' },
  medium: { mode: 'smooth', sigma: 1.0, maxCrop: 0.22, label: 'Medium', desc: 'Smooth and steady, still follows where you point. Good default.' },
  max: { mode: 'lock', sigma: 1.0, maxCrop: 0.35, label: 'Max', desc: 'Holds the shot as still as possible, like a tripod. Zooms in the most.' },
};
const STORE = 'macrocut.v5';
const prefsJSON = () => JSON.stringify({ stab: state.stab, exp: state.exp, smoothSlow: state.smoothSlow, soundPrefs: state.soundPrefs });
const persist = () => { scheduleSave(); try { localStorage.setItem(STORE, prefsJSON()); } catch (e) { /* ignore */ } };

// ───────────── toast / progress ─────────────
let toastTimer = null;
function toast(msg, ms = 0) {
  clearTimeout(toastTimer); const t = $('toast'); t.textContent = msg; t.style.display = 'block';
  if (ms) toastTimer = setTimeout(() => { t.style.display = 'none'; }, ms);
}
const hideToast = () => { $('toast').style.display = 'none'; };
const progress = p => { state.progress = p; $('progressBar').style.width = p == null ? '0' : `${Math.round(p * 100)}%`; };

// ───────────── renderer ─────────────
let renderer;

const fmt = s => { const m = Math.floor(s / 60); return `${String(m).padStart(2, '0')}:${(s % 60).toFixed(2).padStart(5, '0')}`; };
const even = x => Math.max(2, Math.round(x / 2) * 2);
const ASPECTS = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1, '16:9': 16 / 9 };

function srcAspect() { return state.clip.dispW / state.clip.dispH; }
// While clips are being made to join (js/app/batch.js), state.fit = { w, h, crop } is the size they all have to be.
function outAspect() {
  if (state.fit && state.fit.crop) return state.fit.w / state.fit.h;
  const A = srcAspect();
  if (state.frame.aspect === 'native') return state.frame.quarter & 1 ? 1 / A : A;
  return ASPECTS[state.frame.aspect];
}
function outputDims(maxShort) {
  const c = state.clip, odd = state.frame.quarter & 1;
  const sw = odd ? c.dispH : c.dispW, sh = odd ? c.dispW : c.dispH, Ao = outAspect();
  let w = sw, h = sw / Ao; if (h > sh) { h = sh; w = sh * Ao; }
  const short = Math.min(w, h);
  if (maxShort && short > maxShort) { const k = maxShort / short; w *= k; h *= k; }
  return [even(w), even(h)];
}
const RES = { source: 2160, '1440': 1440, '1080': 1080, '720': 720 };
// Export sizes named for where the video is going (short side; 'source' = full size, up to 4K).
// maxBitrate: Reddit shrinks every upload to 1080p and re-encodes it, so a bigger file only makes the upload slower:
// 10 Mbps H.264 is plenty to feed its encoder (~75 MB a minute). bitrateMode 'constant' holds the encoder to that
// (the phone's usual mode overshot by ~27% at 4K); where the encoder can't, it falls back to the usual mode.
const DEST = {
  source: { name: h => (h >= 2160 ? 'YouTube 4K' : `Full size ${h}p`), hint: 'Sharpest, biggest file, slowest to make. Best for YouTube.' },
  '1440': { name: () => 'YouTube fast · 1440p', hint: 'Quicker to make and still sharp on YouTube.' },
  '1080': { name: () => 'Reddit · 1080p', hint: 'The size Reddit shows anyway (it shrinks bigger videos and re-encodes them), so it uploads in minutes, not hours.', maxBitrate: 10e6, bitrateMode: 'constant', tag: 'reddit' },
  '720': { name: () => 'Small · 720p', hint: 'Smallest and quickest, for messages.' },
};
// what the encoder is asked for (same rule as the engine), for the size estimate
const targetBitrate = (w, h, fps, k) => Math.min((DEST[k] && DEST[k].maxBitrate) || 80e6, Math.max(6e6, Math.round(w * h * fps * 0.22)));
// The picture inside a joined video's frame: the whole of a clip that's another shape, black either side (bars, in pixels).
// Returns the framing map for that frame, from the clip's own (M: 4 numbers per frame; output height = 1).
function fitted(M) {
  const F = state.fit; if (!F || F.crop) return { M, bars: null };
  const A = outAspect(), k = Math.min(1, F.w / F.h / A), bars = [Math.max(0, Math.round((F.w - F.h * A) / 2)), Math.max(0, Math.round(F.h * (1 - k) / 2))];
  if (bars[0] < 2 && bars[1] < 2) return { M, bars: null };
  const o = M.slice(); for (let i = 0; i < o.length; i += 4) { o[i] /= k; o[i + 1] /= k; }
  return { M: o, bars };
}
function exportDims() { return outputDims(RES[state.exp.res] || 2160); }
function previewDims() {
  const [w, h] = outputDims(2160), k = Math.min(1, 1280 / Math.max(w, h));
  return [even(w * k), even(h * k)];
}

function keptMask() {
  const c = state.clip, m = new Uint8Array(c.times.length);
  c.times.forEach((t, i) => { m[i] = state.segments.some(s => t >= s.start - 1e-4 && t <= s.end + 1e-4) ? 1 : 0; });
  return m;
}

// ── flicker stripes (js/band.js): found by the shake measurement, removed from every frame while on ──
function stripesFound() { const b = state.analysis && state.analysis.band; return !!(b && b.found); }
function stripesOn() { return stripesFound() && (state.deband.on == null ? true : !!state.deband.on); }
let dbCache = { key: null, fn: null };
function stripesFn() {
  if (!stripesOn()) return null;
  const b = state.analysis.band, key = b.t0 + '/' + b.F + '/' + state.deband.strength;
  if (dbCache.key !== key || dbCache.band !== b) dbCache = { key, band: b, fn: debander(b, state.deband.strength) };
  return dbCache.fn;
}
// What's put right in every frame as it goes onto the GPU, before anything else sees it: flicker stripes, then uneven
// brightness. (time, frame info) → the GPU's settings for that frame, or null when there's nothing to do.
const NO_STRIPES = { q: 0, F: 0, ph: 0, c: new Float32Array(6), M: 0, tone: new Float32Array(16), k: 0 };
function debandFn() {
  const stripes = stripesFn(), ev = lightShift();
  if (!ev) return stripes;
  const T = state.clip.times, { F, shift, on } = ev;
  return (t, info) => {
    const u = stripes ? stripes(t, info) : null, k = frameAt(T, t);
    // an HDR signal the browser didn't convert is converted first, in every frame, so they're all the same kind
    if (!on[k] && !info.hdr) return u;
    return { ...(u || NO_STRIPES), lut: on[k] ? shiftTable(F, shift[k]) : null, hdr: info.hdr, w: info.texW, h: info.texH };
  };
}
function debandAt(i, info) { const f = debandFn(); return f && state.clip ? f(state.clip.times[i], info) : null; }

// ── even out brightness (js/expo.js): the exposure over the clip, from the shake measurement, held level. Not for clips
// on a black background: there the subject moving through the light looks the same as the exposure changing. ──
function evenUsable() { return !!(state.analysis && state.analysis.ev) && !darkFound(); }
const evenOf = sg => (sg && sg.even) || state.even;   // a part's own setting, or the whole clip's
function effEven() { return partMode() ? evenOf(state.segments[activeSeg()]) : state.even; }
function setEffEven(change) {
  const E = { ...effEven(), ...change };
  if (partMode()) { state.segments[activeSeg()].even = E; renderSegments(); } else state.even = E;
}
function evenOn() { return evenUsable() && state.segments.some(s => evenOf(s).on); }
const fits = new WeakMap();   // analysis → its exposure (worked out once)
function exposureFit() {
  const a = state.analysis; if (!evenUsable()) return null;
  if (!fits.has(a)) { const f = fitExposure(a.ev); f.F = fromHdr(f.F, a.evHdr); fits.set(a, f); }
  return fits.get(a);
}
const framesIn = segs => Uint8Array.from(state.clip.times, t => (segs.some(s => t >= s.start - 1e-4 && t <= s.end + 1e-4) ? 1 : 0));
// { F, on, shift } per frame: whether it's levelled, and how far it moves along the response curve; null when it's off
let evCache = { fit: null, key: null };
function evenShift() {
  if (!evenOn()) return null;
  const fit = exposureFit(), key = JSON.stringify([state.even, state.segments.map(s => [s.start, s.end, s.even])]);
  if (evCache.fit === fit && evCache.key === key) return evCache.out;
  const T = state.clip.times, segs = state.segments, on = new Uint8Array(T.length), shift = new Float32Array(T.length);
  const level = (cfg, own) => (cfg.at != null ? fit.E[frameAt(T, cfg.at)] : usualLevel(fit.E, framesIn(own)));
  const shared = segs.filter(s => !s.even), whole = level(state.even, shared.length ? shared : segs), lv = segs.map(s => (s.even ? level(s.even, [s]) : whole));
  for (let i = 0; i < T.length; i++) {
    const k = segmentAt(segs, T[i]), cfg = evenOf(segs[k]);   // outside the kept parts: the whole clip's setting
    if (cfg.on) { on[i] = 1; shift[i] = cfg.strength * ((k >= 0 ? lv[k] : whole) - fit.E[i]); }
  }
  evCache = { fit, key, out: { F: fit.F, on, shift } };
  return evCache.out;
}
const shiftAt = i => { const e = lightShift(); return e && e.on[i] ? e.shift[i] : 0; };

// ── light on the spider: where it is (js/subject.js), from a look at a couple of frames a second ──
// A finding: { w, h, i: frame numbers looked at, raw: Uint8Array mask per look (as filmed), v: how bright the spider was in each
// (0…255 coded, NaN = not there), taps, stones: [{ i, m }] masks at frames in between, where it didn't move in a straight line }. The masks are carried between looks with the camera's movement, so what's worked
// out from them is remade when the clip is measured again.
const camAt = i => (state.analysis ? state.analysis.C[i] : IDENT);
const builtFor = new WeakMap();
const finding = () => state.tracks.get(state.spot.tr) || null;
function trackNow(F = finding()) {
  if (!F) return null;
  const b = builtFor.get(F); if (b && b.a === state.analysis) return b.T;
  const all = [...F.i.map((i, k) => ({ i, k, m: F.raw[k] })), ...(F.stones || [])].sort((p, q) => p.i - q.i), T = buildTrack(all.map(q => ({ t: state.clip.times[q.i], C: camAt(q.i), m: Float32Array.from(q.m, v => v / 255) })), F.w, F.h);
  T.look = []; all.forEach((q, j) => { if (q.k != null) T.look[q.k] = j; });   // which of its masks belong to the looks
  builtFor.set(F, { a: state.analysis, T }); return T;
}
// brightness → exposure: this clip's own response where it was measured, else the usual one
let usualF = null;
function responseF() { const f = exposureFit(); return f ? f.F : (usualF = usualF || responseCurve(PRIOR)); }
const onCurve = (F, v) => { const j = Math.min(254, v | 0); return F[j] + (v - j) * (F[j + 1] - F[j]); };
// How bright the spider is in each look, in stops, with the levelling given (per frame, or null)
function spiderLevels(F, ev) { const R = responseF(); return F.v.map((v, k) => (v === v ? (onCurve(R, v) + (ev && ev.on[F.i[k]] ? ev.shift[F.i[k]] : 0)) / PER_STOP : NaN)); }
let ltCache = {};
// Evening out and the spider's ride together: { F, on, shift } per frame, or null
function lightShift() {
  const ev = evenShift(), S = state.spot, F = S.on && S.ride ? finding() : null; if (!F) return ev;
  if (ltCache.ev === ev && ltCache.F === F && ltCache.a === state.analysis) return ltCache.out;
  const t = F.i.map(i => state.clip.times[i]), r = ride(t, spiderLevels(F, ev)); let out = ev;
  if (r.some(x => Math.abs(x) > 0.02)) {
    const by = overTime(t, r, state.clip.times), on = new Uint8Array(by.length).fill(1), shift = by.map((x, i) => x * PER_STOP + (ev && ev.on[i] ? ev.shift[i] : 0));
    out = { F: responseF(), on, shift };
  }
  ltCache = { ev, F, a: state.analysis, out }; return out;
}
// The light for the frame at time t, for the renderer (it travels with the look, so everything that draws a frame gets it)
let spCache = {};
// (always: even when the light on it is 0, to see where it is; show: 0…1, What's lit — only ever asked for by the preview, so it can't get into anything saved)
function spotAt(t, always = false, show = 0) {
  const S = state.spot; if (!state.clip || !(S.on || show || always)) return null;
  if (!show && !always && Math.abs(S.lift) < 0.01 && Math.abs(S.dim) < 0.01) return null;
  const T = trackNow(); if (!T) return null;
  if (spCache.T !== T || spCache.t !== t) spCache = { T, t, mask: maskAt(T, t, camAt(frameAt(state.clip.times, t))) };
  return { mask: spCache.mask, w: T.w, h: T.h, lift: S.on ? S.lift : 0, dim: S.on ? S.dim : 0, top: S.top, show };
}
// The phone's white balance drifting, put right: { temp, tint, most } per frame (in the look's own Temperature and Tint), or null
const hueFor = new WeakMap();
function hueShift(F = finding()) {
  if (!F || !state.analysis) return null; const was = hueFor.get(F); if (was && was.a === state.analysis) return was.out;
  const at = F.i.map(i => ({ t: state.clip.times[i], C: camAt(i) })), D = holdColour(F.px, F.raw, at, F.w, F.h), w = at.map((_, k) => shiftToWB(D.rg[k], D.bg[k])), t = at.map(q => q.t), T = state.clip.times; let out = null;
  const most = at.reduce((m, _, k) => Math.max(m, Math.hypot(D.rg[k], D.bg[k])), 0); if (most > 0.03) out = { temp: overTime(t, w.map(q => q.temp), T), tint: overTime(t, w.map(q => q.wbTint), T), most };
  hueFor.set(F, { a: state.analysis, out }); return out;
}
const within = v => Math.max(-1, Math.min(1, v));
// A resolved look for the frame at time t, with the spider's light and the steadied colour in it
function withSpot(look, t, show = 0) {
  const spot = spotAt(t, false, show), h = state.spot.on && state.spot.hue ? hueShift() : null; if (!spot && !h) return look;
  const L = { ...look }; if (spot) L.spot = spot; if (h) { const i = frameAt(state.clip.times, t); L.temp = within(L.temp + h.temp[i]); L.wbTint = within(L.wbTint + h.tint[i]); } return L;
}
// What the Even out brightness box says about the part being edited, or the kept parts: exposureSwing + blown (seconds)
let swCache = { fit: null, key: null };
function evenSwing() {
  const fit = exposureFit(); if (!fit) return null;
  const segs = partMode() ? [state.segments[activeSeg()]] : state.segments, key = segs.map(s => `${s.start}-${s.end}`).join();
  if (swCache.fit !== fit || swCache.key !== key) { const m = framesIn(segs), T = state.clip.times; swCache = { fit, key, out: { ...exposureSwing(fit.E, T, m), blown: blownSecs(state.analysis.ev, T, m) } }; }
  return swCache.out;
}
// ── black background (UV / night clips): steady by following the glow, onto black, without zooming in ──
function darkFound() { return !!(state.analysis && state.analysis.glow && darkBackground(state.analysis.glow)); }
function darkMode() { return !!(state.analysis && state.analysis.glow && state.analysis.glow.cx) && (state.stab.dark == null ? darkFound() : !!state.stab.dark); }
let glowCache = { a: null, C: null };
function glowC() {
  const a = state.analysis;
  if (glowCache.a !== a) glowCache = { a, C: a && a.glow && a.glow.cx ? glowCameras(a.glow.cx, a.glow.cy) : null };
  return glowCache.C;
}

// ── soft joins: lengths in output frames for the export (js/engine.js applyJoins). Each dissolve keeps its outgoing
// frames on the GPU (output size, 4 bytes a pixel): at most ~256 MB of them, so at 4K a dissolve is a little shorter. ──
const JOIN_SECS = 0.3, FADE_IN_SECS = 0.25, FADE_OUT_SECS = 0.6;
function joinsFor(fps, w, h) {
  const rp = activeReplays().length > 0;
  if (!state.joins && !rp) return null;
  const mem = Math.max(1, Math.floor(256e6 / (w * h * 4))), n = Math.min(Math.round(JOIN_SECS * fps), mem);
  if (!state.joins) return { n: 0, fadeIn: 0, fadeOut: 0, rn: n };   // slow-motion replays dissolve in and out whatever the other joins do
  return { n, fadeIn: Math.round(FADE_IN_SECS * fps), fadeOut: Math.round(FADE_OUT_SECS * fps), ...(rp ? { rn: n } : {}) };
}

function planOpts(withStab) {
  const st = state.stab, fr = state.frame, c = state.clip;
  const dark = withStab && st.on && darkMode() && !!glowC();
  return {
    C: withStab && state.analysis && st.on ? (dark ? glowC() : state.analysis.C) : null,
    free: dark,
    // black background with soft joins: hold the subject in one place, so each dissolve lands it on itself
    times: c.times, kept: keptMask(), mode: dark && state.joins ? 'lock' : LEVELS[st.level].mode, sigma: LEVELS[st.level].sigma, strength: 1,
    rotation: dark ? false : st.rotation, zoom: dark ? false : st.zoom, maxCrop: st.maxCrop,
    A: srcAspect(), Ao: outAspect(), quarter: fr.quarter, rot: fr.rot * Math.PI / 180,
    zoomUser: fr.zoom, panX: fr.panX, panY: fr.panY,
  };
}

let planDirty = false;
function markPlanDirty() { planDirty = true; }
function setRenderer(r) { renderer = r; }
function recompute() {
  if (!state.clip) return;
  const [pw, ph] = previewDims();
  renderer.setSize(pw, ph);
  state.plan = computeStabilisation(planOpts(true));
  state.planRaw = computeStabilisation(planOpts(false));
  updateStabStatus(); updateStabChip(); drawMotionGraph();
  planDirty = false;
}
function invalidate() { planDirty = true; requestDraw(); scheduleSave(); }

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return; drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}
function currentIndex() { return frameAt(state.clip.times, state.mediaTime); }
// ── per-part settings: Look and Speed can differ per part of the timeline ──
function partMode() { return state.scope === 'part' && state.segments.length > 1; }
function activeSeg() { const k = segmentAt(state.segments, state.mediaTime); return k >= 0 ? k : Math.min(state.sel, state.segments.length - 1); }
// Looks are stored as preset + tweaks; the renderer wants plain numbers.
function resolvedLookAt(segs, base, t) {
  return lookAt(segs.map(x => x.look ? { start: x.start, end: x.end, look: resolveLook(x.look) } : x), resolveLook(base), t);
}
const lookOff = t => { const k = segmentAt(state.segments, t), sg = state.segments[k]; return !!((sg && sg.look) || state.look).off; };
function lookAtTime(t, show = 0) { const L = resolvedLookAt(state.segments, state.look, t); return lookOff(t) ? L : withSpot(L, t, show); }
function effLook() { if (!partMode()) return state.look; const sg = state.segments[activeSeg()]; return (sg && sg.look) || state.look; }
function editableLook() {
  if (!partMode()) return state.look;
  const sg = state.segments[activeSeg()];
  if (!sg.look) { sg.look = cloneLook(state.look); renderSegments(); }
  return sg.look;
}
function setEditableLook(L) {
  if (!partMode()) { state.look = L; return; }
  state.segments[activeSeg()].look = L; renderSegments();
}
function effSpeed() { if (!partMode()) return state.speed; const sg = state.segments[activeSeg()]; return sg && sg.speed != null ? sg.speed : state.speed; }
// Freeze frames that do something: the ones inside the kept parts, in time order.
function activeFreezes() {
  return state.freezes.filter(f => state.segments.some(s => f.t >= s.start - 1e-4 && f.t < s.end - 1e-4)).sort((a, b) => a.t - b.t);
}
// The freeze on the frame under the playhead, if there is one.
function freezeHere() {
  if (!state.clip) return null;
  const t = state.clip.times[currentIndex()];
  return state.freezes.find(f => Math.abs(f.t - t) < 1e-4) || null;
}
// Slow-motion replays that do something (their moment is in a kept part), the one on the frame under the playhead, and
// where each comes in (core.js placeReplays), for the preview.
function activeReplays() {
  return state.replays.filter(r => state.segments.some(s => r.t >= s.start - 1e-4 && r.t < s.end - 1e-4)).sort((a, b) => a.t - b.t);
}
function replayHere() {
  if (!state.clip) return null;
  const t = state.clip.times[currentIndex()];
  return state.replays.find(r => Math.abs(r.t - t) < 1e-4) || null;
}
function replayPlan() {
  if (!state.clip || !state.replays.length) return [];
  return placeReplays(withFreezes(state.segments, state.freezes, state.clip.times, state.speed), state.replays, state.clip.times, state.speed);
}
// What's silent in the export: slowed / sped-up parts, freezes and replays (for the notes that say so).
function silentBits() { return [anySlow() && 'slowed parts', activeFreezes().length && 'freezes', activeReplays().length && 'replays'].filter(Boolean).join(' and '); }
function anySlow() { return state.segments.some(sg => Math.abs((sg.speed != null ? sg.speed : state.speed) - 1) > 1e-6); }
function syncPartControls() { syncLookUI(); syncEven(); speedSync(); renderScope(); updateSpeedInfo(); }
function renderScope() {
  const multi = state.segments.length > 1, k = activeSeg(), sg = state.segments[k];
  document.querySelectorAll('[data-scope-bar]').forEach(bar => {
    bar.classList.toggle('show', multi);
    bar.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.dataset.scope === state.scope));
    const isLook = !!bar.closest('#tab-look'), own = sg && (isLook ? sg.look || sg.even : sg.speed != null);
    bar.querySelector('.scope-hint').textContent = state.scope === 'part'
      ? `Editing part ${k + 1} of ${state.segments.length}: the one under the playhead. Move the playhead to edit another part.`
      : `Editing the whole clip.${state.segments.some(x => isLook ? x.look || x.even : x.speed != null) ? ' Parts you changed separately keep their own settings.' : ''}`;
    bar.querySelector('.scope-reset').style.display = state.scope === 'part' && own ? '' : 'none';
  });
}
function applyPreviewRate() {
  if (!state.clip) return;
  // (a browser won't play slower than 1/16)
  const r = state.replaying ? Math.max(0.0625, replaySpeedAt(state.replaying.r, video.currentTime)) : speedAt(state.segments, state.speed, video.currentTime);
  if (Math.abs(video.playbackRate - r) > 1e-3) video.playbackRate = r;
}
function currentM() {
  const i = currentIndex(), P = state.compare ? state.planRaw : state.plan;
  return P.M.subarray(4 * i, 4 * i + 4);
}
function draw() {
  if (!state.clip || !renderer || !renderer.srcInfo || (!state.plan && !planDirty)) return;
  state.draws = (state.draws || 0) + 1;
  if (planDirty) recompute();
  // the frame on the GPU was levelled for settings that have changed since (a trim, another part's switch): put it up again
  const up = state.evenUp, i = currentIndex();
  if (up && up.i === i && Math.abs(up.shift - (state.compare ? 0 : shiftAt(i))) > 0.004) uploadVideo();
  const [, eh] = exportDims();
  renderer.render(currentM(), lookAtTime(state.mediaTime, state.tab === 'tab-look' ? state.showSpot : 0), { raw: state.compare, pxScale: renderer.size[1] / eh, split: state.compare ? null : state.split, black: !state.compare && darkMode() && state.stab.on });
  if (state.split != null) layoutSplit();
  for (const fn of drawnHooks) fn();
}
// things that follow the picture (the Look tab's histogram)
const drawnHooks = [];
function onDrawn(fn) { drawnHooks.push(fn); }

export function initBase() {
  video = $('video');
  view = $('view');
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (s) {
      Object.assign(state.stab, s.stab || {}, { roi: null, roiMode: 'all' });
      Object.assign(state.exp, s.exp || {});
      if (typeof s.smoothSlow === 'boolean') state.smoothSlow = s.smoothSlow;
      if (s.soundPrefs) Object.assign(state.soundPrefs, s.soundPrefs);
    }
  } catch (e) { /* storage unavailable */ }
  try { renderer = new Renderer(view); } catch (e) { toast('WebGL2 is not available in this browser: ' + e.message); }
  document.querySelectorAll('[data-scope-bar]').forEach(bar => {
    bar.querySelectorAll('.pill-btn').forEach(b => b.onclick = () => { state.scope = b.dataset.scope; syncPartControls(); });
    bar.querySelector('.scope-reset').onclick = () => {
      const sg = state.segments[activeSeg()];
      if (bar.closest('#tab-look')) { delete sg.look; delete sg.even; } else delete sg.speed;
      renderSegments(); syncPartControls(); requestDraw(); applyPreviewRate();
    };
  });
}

export { $, PER_STOP, fitted, DEST, JOIN_SECS, darkFound, joinsFor, darkMode, debandAt, debandFn, EVEN_OFF, effEven, evenOn, evenSwing, evenUsable, glowC, onDrawn, setEffEven, shiftAt, SPOT_OFF, camAt, evenShift, exposureFit, finding, lightShift, lookOff, onCurve, responseF, spiderLevels, spotAt, hueShift, trackNow, withSpot, stripesFound, stripesOn, LEVELS, LOST_ACCESS, RES, STORE, activeFreezes, activeReplays, activeSeg, anySlow, freezeHere, replayHere, replayPlan, silentBits, applyPreviewRate, currentIndex, currentM, draw, editableLook, effLook, effSpeed, exportDims, fmt, hideToast, invalidate, keptMask, lookAtTime, lostAccess, markPlanDirty, outAspect, outputDims, partMode, persist, planDirty, prefsJSON, previewDims, progress, recompute, renderScope, renderer, requestDraw, setEditableLook, setRenderer, srcAspect, state, syncPartControls, targetBitrate, toast, video, view };
