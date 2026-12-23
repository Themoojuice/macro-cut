// MacroCut: Shared state, small helpers, preview drawing and the edit plan (framing, looks, speeds per part).
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { Renderer } from '../gpu.js';
import { defaultLook, cloneLook, resolveLook } from '../look.js';
import { computeStabilisation, frameAt, glowCameras, lookAt, speedAt, segmentAt } from '../core.js';
import { debander, darkBackground } from '../band.js';
import { evenGains, exposureSwing, exposureTrack } from '../light.js';
import { SOUND_DEFAULTS } from '../sound.js';
import { layoutSplit, updateStabChip } from './clip.js';
import { drawMotionGraph, renderSegments } from './timeline.js';
import { speedSync, syncLookUI, updateSpeedInfo, updateStabStatus } from './controls.js';
import { scheduleSave } from './history.js';

const $ = id => document.getElementById(id);
// The phone sometimes takes back read access to a picked clip: say how to get it back.
const LOST_ACCESS = 'MacroCut can\'t read the clip any more (the phone took back access). Tap 📂 and open the same clip again: your edit comes back.';
const lostAccess = e => !!e && (/NotReadable|NotFound/.test(e.name || '') || /could not be read|could not be found/i.test(e.message || ''));
let video, view;   // set in initBase()

// ───────────── state ─────────────
const state = {
  clip: null, segments: [], sel: 0, freezes: [],   // freezes: [{ t: a frame's time, secs }]
  analysis: null, analysing: null,
  stab: { on: false, level: 'medium', maxCrop: 0.22, rotation: true, zoom: true, roiMode: 'all', roi: null, dark: null },
  deband: { on: null, strength: 1 },   // flicker stripes: on null = automatic (on when the measurement finds them)
  even: { on: false, strength: 1 },   // even out brightness: undo the phone's exposure changing mid-clip (js/light.js)
  joins: false,   // soft joins (best bits): parts dissolve into each other, fade in and out, in the saved video
  frame: { aspect: 'native', rot: 0, quarter: 0, zoom: 1, panX: 0, panY: 0 },
  look: defaultLook(),
  speed: 1, scope: 'part', smoothSlow: true,
  exp: { res: 'source', fps: 'auto', audio: true, clean: false, focus: 'off', hevc: false, bbLen: 30 },
  sound: { ...SOUND_DEFAULTS }, soundPrefs: { voice: true, hiss: 'low', bangs: 'auto' },
  muted: false, playing: false, compare: false,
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
const progress = p => { $('progressBar').style.width = p == null ? '0' : `${Math.round(p * 100)}%`; };

// ───────────── renderer ─────────────
let renderer;

const fmt = s => { const m = Math.floor(s / 60); return `${String(m).padStart(2, '0')}:${(s % 60).toFixed(2).padStart(5, '0')}`; };
const even = x => Math.max(2, Math.round(x / 2) * 2);
const ASPECTS = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1, '16:9': 16 / 9 };

function srcAspect() { return state.clip.dispW / state.clip.dispH; }
function outAspect() {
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
// (time, frame info) → the GPU's correction for that frame, or null when stripes aren't being removed
function debandFn() {
  if (!stripesOn()) return null;
  const b = state.analysis.band, key = b.t0 + '/' + b.F + '/' + state.deband.strength;
  if (dbCache.key !== key || dbCache.band !== b) dbCache = { key, band: b, fn: debander(b, state.deband.strength) };
  return dbCache.fn;
}
function debandAt(i, info) { const f = debandFn(); return f && state.clip ? f(state.clip.times[i], info) : null; }
// ── even out brightness (js/light.js): the phone's exposure over the clip, from the shake measurement. Not for clips on
// a black background: there the subject moving through the light looks the same as the exposure changing. ──
function evenUsable() { return !!(state.analysis && state.analysis.ev) && !darkFound(); }
let evCache = { a: null };
function evenData() {
  const a = state.analysis; if (!evenUsable()) return null;
  const key = state.segments.map(s => `${s.start.toFixed(4)}-${s.end.toFixed(4)}`).join() + '/' + state.even.strength;
  if (evCache.a !== a) {
    const n = state.clip.times.length, ev = new Float32Array(n), share = new Float32Array(n);
    for (let k = 0; k < n; k++) { ev[k] = a.ev[2 * k]; share[k] = a.ev[2 * k + 1]; }
    evCache = { a, E: exposureTrack(ev, share), key: null };
  }
  if (evCache.key !== key) { const kept = keptMask(); Object.assign(evCache, { key, gains: evenGains(evCache.E, kept, state.even.strength), swing: exposureSwing(evCache.E, state.clip.times, kept) }); }
  return evCache;
}
const evenSwing = () => { const d = evenData(); return d ? d.swing : null; };
// time → stops to add, or null when it's off (the export takes this once; the preview asks per frame)
function evenFn() {
  const d = state.even.on ? evenData() : null; if (!d) return null;
  const T = state.clip.times, g = d.gains;
  return t => {
    let i = frameAt(T, t); if (T[i] > t && i > 0) i--;
    const j = Math.min(T.length - 1, i + 1), u = j > i ? Math.min(1, Math.max(0, (t - T[i]) / (T[j] - T[i]))) : 0;
    return g[i] + u * (g[j] - g[i]);
  };
}
function evenAt(t) { const f = evenFn(); return f ? f(t) : 0; }
const withStops = (L, e) => e ? { ...L, exposure: L.exposure + e } : L;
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
  if (!state.joins) return null;
  const mem = Math.max(1, Math.floor(256e6 / (w * h * 4)));
  return { n: Math.min(Math.round(JOIN_SECS * fps), mem), fadeIn: Math.round(FADE_IN_SECS * fps), fadeOut: Math.round(FADE_OUT_SECS * fps) };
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
function lookAtTime(t) { return withStops(resolvedLookAt(state.segments, state.look, t), evenAt(t)); }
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
// What's silent in the export: slowed / sped-up parts and freezes (for the notes that say so).
function silentBits() { return [anySlow() && 'slowed parts', activeFreezes().length && 'freezes'].filter(Boolean).join(' and '); }
function anySlow() { return state.segments.some(sg => Math.abs((sg.speed != null ? sg.speed : state.speed) - 1) > 1e-6); }
function syncPartControls() { syncLookUI(); speedSync(); renderScope(); updateSpeedInfo(); }
function renderScope() {
  const multi = state.segments.length > 1, k = activeSeg(), sg = state.segments[k];
  document.querySelectorAll('[data-scope-bar]').forEach(bar => {
    bar.classList.toggle('show', multi);
    bar.querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', b.dataset.scope === state.scope));
    const isLook = !!bar.closest('#tab-look'), own = sg && (isLook ? sg.look : sg.speed != null);
    bar.querySelector('.scope-hint').textContent = state.scope === 'part'
      ? `Editing part ${k + 1} of ${state.segments.length}: the one under the playhead. Move the playhead to edit another part.`
      : `Editing the whole clip.${state.segments.some(x => isLook ? x.look : x.speed != null) ? ' Parts you changed separately keep their own settings.' : ''}`;
    bar.querySelector('.scope-reset').style.display = state.scope === 'part' && own ? '' : 'none';
  });
}
function applyPreviewRate() {
  if (!state.clip) return;
  const r = speedAt(state.segments, state.speed, video.currentTime);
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
  const [, eh] = exportDims();
  renderer.render(currentM(), lookAtTime(state.mediaTime), { raw: state.compare, pxScale: renderer.size[1] / eh, split: state.compare ? null : state.split, black: !state.compare && darkMode() && state.stab.on });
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
      if (bar.closest('#tab-look')) delete sg.look; else delete sg.speed;
      renderSegments(); syncPartControls(); requestDraw(); applyPreviewRate();
    };
  });
}

export { $, DEST, JOIN_SECS, darkFound, joinsFor, darkMode, debandAt, debandFn, evenAt, evenFn, evenSwing, evenUsable, glowC, withStops, onDrawn, stripesFound, stripesOn, LEVELS, LOST_ACCESS, RES, STORE, activeFreezes, activeSeg, anySlow, freezeHere, silentBits, applyPreviewRate, currentIndex, currentM, draw, editableLook, effLook, effSpeed, exportDims, fmt, hideToast, invalidate, keptMask, lookAtTime, lostAccess, markPlanDirty, outAspect, outputDims, partMode, persist, planDirty, prefsJSON, previewDims, progress, recompute, renderScope, renderer, requestDraw, setEditableLook, setRenderer, srcAspect, state, syncPartControls, targetBitrate, toast, video, view };
