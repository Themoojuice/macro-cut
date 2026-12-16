// MacroCut: Tabs and the Steady / Frame / Look / Speed controls.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { baseOf, oneSided, hasTweaks } from '../look.js';
import { clampPan } from '../core.js';
import { analyseClip } from '../engine.js';
import { $, LEVELS, LOST_ACCESS, activeSeg, anySlow, applyPreviewRate, currentIndex, draw, editableLook, effLook, effSpeed, invalidate, lostAccess, outAspect, partMode, persist, progress, recompute, renderScope, requestDraw, srcAspect, state, toast, view } from './base.js';
import { keepAwake, parkVideo, updateStabChip } from './clip.js';
import { drawHeatmap, drawMotionGraph, renderSegments } from './timeline.js';
import { renderSound } from './sound.js';
import { scheduleSave } from './history.js';

// ───────────── stabilise controls ─────────────
function pills(groupId, attr, value) {
  document.querySelectorAll(`#${groupId} .pill-btn`).forEach(b => b.classList.toggle('active', b.dataset[attr] === String(value)));
}
function bindRange(id, get, set, label) {
  const el = $(id), lab = $('v-' + id);
  el.addEventListener('input', () => { set(parseFloat(el.value)); if (lab) lab.textContent = label(parseFloat(el.value)); invalidate(); persist(); });
  return () => { el.value = get(); if (lab) lab.textContent = label(get()); };
}
let syncers;   // set in initControls()

function setStabOn(on) {
  state.stab.on = on; $('stabOn').checked = on;
  if (on && !state.analysis && state.clip) analyse();
  if (!on && state.analysing) state.analysing.abort();
  invalidate(); updateStabStatus(); updateStabChip(); persist();
}

function syncControls() {
  syncers.forEach(f => f());
  $('stabRot').checked = state.stab.rotation; $('stabZoom').checked = state.stab.zoom;
  $('stabOn').checked = state.stab.on;
  pills('stabLevel', 'level', state.stab.level); pills('roiMode', 'roi', state.stab.roiMode);
  $('levelDesc').textContent = LEVELS[state.stab.level].desc;
  pills('aspectGroup', 'aspect', state.frame.aspect);
  syncLookUI(); speedSync(); renderScope();
  $('smoothSlow').checked = state.smoothSlow;
  updateStabStatus();
}

function updateStabStatus() {
  const el = $('stabStatus'), a = state.analysis, p = state.plan, st = state.stab;
  if (!p && state.clip) return;
  $('stabSub').textContent = st.on ? `On · ${LEVELS[st.level].label}` : 'Off';
  if (state.analysing) return;
  if (!state.clip) { el.textContent = 'Open a clip, then switch this on.'; return; }
  if (!st.on) { el.textContent = a ? 'Switch on to use the steadied version.' : 'Switch on to steady the shake. The first time, it measures the shake in your clip (takes about as long as the clip).'; return; }
  if (!a) { el.textContent = ''; return; }
  const parts = [`<b>✓ Steadied</b> · zoomed in ${Math.round(p.cropPct)}% to hide the moving edges.`];
  const weak = a.ok.reduce((s, v) => s + (v ? 0 : 1), 0);
  if (weak > a.ok.length * 0.02) parts.push('Some blurry moments couldn\'t be measured; they\'re smoothed over.');
  if (p.limitedFrames > a.ok.length * 0.1) parts.push(`<span class="warn">Your camera moved a lot in places, so those bits are a little less steady.${st.level !== 'max' ? ' Max (or more zoom-in) helps.' : ''}</span>`);
  if (st.roi) parts.push('Keeping the tapped spot still.');
  el.innerHTML = parts.join(' ');
}

async function analyse() {
  if (!state.clip) return;
  if (state.analysing) { state.analysing.abort(); return; }
  const ac = new AbortController(); state.analysing = ac;
  const t0 = performance.now();
  const el = $('stabStatus');
  updateStabChip();
  el.innerHTML = 'Measuring the shake… <a href="#" id="cancelAnalyse">cancel</a>';
  $('cancelAnalyse').onclick = ev => { ev.preventDefault(); ac.abort(); };
  const resume = await parkVideo();
  const awake = await keepAwake();
  try {
    const res = await analyseClip(state.clip, {
      roi: state.stab.roi, signal: ac.signal,
      onProgress: p => { progress(p); const s = el.querySelector('span') || el; el.innerHTML = `Measuring the shake… ${Math.round(p * 100)}% <a href="#" id="cancelAnalyse">cancel</a>`; $('cancelAnalyse').onclick = ev => { ev.preventDefault(); ac.abort(); }; void s; },
    });
    if (res) {
      state.analysis = res; drawHeatmap(); scheduleSave();
      toast(state.stab.on ? `✓ Steadied (${((performance.now() - t0) / 1000).toFixed(0)} s). Tap ❖ to compare before/after` : `✓ Clip measured (${((performance.now() - t0) / 1000).toFixed(0)} s)`, 3500);
    } else if (state.stab.on && !state.analysis) { state.stab.on = false; }
  } catch (e) {
    console.error(e); toast(lostAccess(e) ? LOST_ACCESS : 'Couldn\'t measure the shake: ' + e.message, 6000);
    if (!state.analysis) state.stab.on = false;
  }
  state.analysing = null; progress(null); awake();
  syncControls(); invalidate(); updateStabChip(); drawMotionGraph();
  await resume();
}

// ───────────── frame controls + gestures ─────────────
function clampFramePan() {
  const f = state.frame;
  [f.panX, f.panY] = clampPan(srcAspect(), outAspect(), f.quarter, f.rot * Math.PI / 180, f.zoom, f.panX, f.panY);
}

const pointers = new Map();
let gesture = null;
function canvasToOut(e) {
  const r = view.getBoundingClientRect(), Ao = r.width / r.height;
  return [((e.clientX - r.left) / r.width - 0.5) * Ao, (e.clientY - r.top) / r.height - 0.5, r];
}
function startGesture() {
  const pts = [...pointers.values()], f = state.frame;
  gesture = { pts, panX: f.panX, panY: f.panY, zoom: f.zoom, rot: f.rot };
  if (pts.length >= 2) { gesture.d = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]); gesture.a = Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]); }
}
const endPointer = e => {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size) startGesture(); else { gesture = null; recompute(); draw(); }
};

function updateReticle() {
  const r = $('reticle'), s = state.stab;
  if (state.tab === 'tab-stab' && s.roiMode === 'tap' && s.roiScreen) {
    const vr = $('viewport').getBoundingClientRect();
    r.style.display = 'block'; r.style.left = `${s.roiScreen[0] - vr.left}px`; r.style.top = `${s.roiScreen[1] - vr.top}px`;
  } else r.style.display = 'none';
}

// ───────────── look ─────────────
// Each slider is a tweak on top of the chosen preset: 0 = the preset exactly (where every slider starts),
// right = more, left = less, all the way to the setting's limit at each end. Effects that can't go below
// nothing (sharpening with no preset) only go right. Double-tap a slider to put it back to 0.
const LOOK_UI = [
  ['Light'],
  ['exposure', 'Exposure'], ['contrast', 'Contrast'], ['shadows', 'Brighten shadows'], ['highlights', 'Calm bright areas'],
  ['Detail'],
  ['cas', 'Sharpen'], ['detail', 'Hair & texture'], ['denoise', 'Smooth background'],
  ['Colour'],
  ['saturation', 'Colour strength'], ['vibrance', 'Boost dull colours'], ['warmth', 'Cool ↔ warm'], ['tint', 'Green ↔ pink'],
];
const LOOK_HINT = {
  exposure: 'Like the camera\'s exposure: brighter or darker in stops (±50 = 1 stop). Bright areas roll off smoothly instead of burning out.',
  cas: 'Crisper fine edges. Grain in the blurry background isn\'t sharpened.',
  detail: 'Makes hairs, eye facets and leaf texture stand out without outlining the spider.',
  denoise: 'Irons out grain and blotchy compression in the out-of-focus background; the spider is left alone. Little to do on an already clean background.',
};
const PRESET_NOTE = {
  natural: '<b>Natural</b>: crisp edges, a little hair detail, gentle colour.',
  pop: '<b>Spood pop</b>: strong hair and eye detail, smoother background, punchier colour and shine.',
  none: '<b>No preset</b>: the clip as filmed, plus only your slider changes.',
};
const signed = n => n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
function lookChanged() { syncLookUI(); renderScope(); requestDraw(); persist(); }
let lookRows;   // set in initControls()
function syncLookUI() {
  const L = effLook(), base = baseOf(L);
  for (const { key, row, inp, b } of lookRows) {
    const one = oneSided(key, base), a = Math.round((L.adj[key] || 0) * 100), shown = one ? Math.max(0, a) : a;
    inp.min = one ? 0 : -100; inp.value = shown;
    row.classList.toggle('two-sided', !one);
    const lo = one ? 0 : -100, z = (0 - lo) / (100 - lo) * 100, v = (shown - lo) / (100 - lo) * 100;
    // track fill runs from the 0 mark to the thumb (thumb travel is inset by half its width)
    const px = q => `calc(11px + (100% - 22px) * ${q / 100})`;
    inp.style.setProperty('--f0', px(Math.min(z, v))); inp.style.setProperty('--f1', px(Math.max(z, v)));
    b.textContent = signed(shown);
  }
  $('lookSliders').classList.toggle('look-off', !!L.off);
  document.querySelectorAll('#lookPresets .pill-btn').forEach(btn =>
    btn.classList.toggle('active', btn.dataset.preset === 'off' ? !!L.off : !L.off && L.preset === btn.dataset.preset));
  const tweaked = hasTweaks(L);
  $('lookStatus').innerHTML = L.off
    ? '<b>Off</b>: showing the clip exactly as filmed. Tap Off again to bring your look back.'
    : PRESET_NOTE[L.preset || 'none'] + (tweaked ? ' Plus your slider changes.' : ' Sliders start at 0 = the preset as-is.');
  $('btnLookReset').style.display = tweaked ? '' : 'none';
}

// ───────────── speed ─────────────
function speedLabel(v) { return Math.abs(v - 1) < 1e-6 ? 'normal' : `${+v.toFixed(2)}×`; }
function setSpeed(v) {
  scheduleSave();
  v = Math.round(v * 100) / 100;
  if (partMode()) { state.segments[activeSeg()].speed = v; renderSegments(); }
  else state.speed = v;
  applyPreviewRate(); speedSync(); updateSpeedInfo();
}
function speedSync() {
  const v = effSpeed();
  pills('speedGroup', 'speed', String(v));
  const el = $('speed'); if (el && +el.value !== v) el.value = v;
  $('v-speed').textContent = speedLabel(v);
}
function updateSpeedInfo() {
  const el = $('speedInfo'); if (!state.clip) { el.textContent = 'Open a clip first.'; return; }
  const f = state.clip.fps, sp = effSpeed(), eff = f * sp, who = partMode() ? 'This part plays' : 'Plays';
  let msg;
  if (sp === 1) msg = `${who} at normal speed (your clip is ${Math.round(f)} frames per second).`;
  else if (sp > 1) msg = `${who} ${sp}× faster.`;
  else if (eff >= Math.min(60, f) - 0.5) msg = `<span class="good">Smooth slow motion.</span> ${who} with ${Math.round(eff)} real frames per second from your ${Math.round(f)} fps clip.`;
  else if (state.smoothSlow) msg = `<span class="good">Smooth slow motion is on.</span> Your clip has ${Math.round(eff)} real frames per second at this speed; the export creates the in-between frames from the motion. The preview still shows the steps. If something moves very fast (a jump), you may see a little smearing in those frames.`;
  else msg = `<span class="warn">Steppy:</span> your ${Math.round(f)} fps clip only has ${Math.round(eff)} real frames per second at this speed. Turn on Smooth slow motion, or film at 120 fps.`;
  if (anySlow()) msg += ' In the export, parts at other speeds are silent; the rest keeps its sound.';
  el.innerHTML = msg;
}

export function initControls() {
  // ───────────── tabs ─────────────
  document.querySelectorAll('.dock-item').forEach(b => b.onclick = () => {
    document.querySelectorAll('.dock-item').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === b.dataset.tab));
    state.tab = b.dataset.tab; updateReticle();
    if (state.tab === 'tab-sound') renderSound();
  });
  syncers = [
    bindRange('maxCrop', () => state.stab.maxCrop, v => { state.stab.maxCrop = v; }, v => `${Math.round(v * 100)}%`),
    bindRange('rot', () => state.frame.rot, v => { state.frame.rot = v; clampFramePan(); }, v => `${v.toFixed(1)}°`),
    bindRange('zoom', () => state.frame.zoom, v => { state.frame.zoom = v; clampFramePan(); }, v => `${v.toFixed(2)}×`),
    bindRange('speed', () => effSpeed(), v => { setSpeed(v); }, v => speedLabel(v)),
  ];
  $('stabRot').onchange = e => { state.stab.rotation = e.target.checked; invalidate(); persist(); };
  $('stabZoom').onchange = e => { state.stab.zoom = e.target.checked; invalidate(); persist(); };
  $('stabOn').onchange = e => setStabOn(e.target.checked);
  document.querySelectorAll('#stabLevel .pill-btn').forEach(b => b.onclick = () => {
    state.stab.level = b.dataset.level; state.stab.maxCrop = LEVELS[b.dataset.level].maxCrop;
    syncControls(); persist();
    if (!state.stab.on) setStabOn(true); else invalidate();
  });
  document.querySelectorAll('#roiMode .pill-btn').forEach(b => b.onclick = () => {
    state.stab.roiMode = b.dataset.roi; pills('roiMode', 'roi', state.stab.roiMode);
    if (state.stab.roiMode === 'all') { const had = !!state.stab.roi; state.stab.roi = null; if (had && state.analysis) analyse(); }
    else toast('Now tap the spot on the picture that should stay still', 2600);
    updateReticle();
  });
  $('btnAnalyse').onclick = () => analyse();
  document.querySelectorAll('#aspectGroup .pill-btn').forEach(b => b.onclick = () => {
    state.frame.aspect = b.dataset.aspect; pills('aspectGroup', 'aspect', b.dataset.aspect); clampFramePan(); invalidate();
  });
  $('btnRotL').onclick = () => { state.frame.quarter = (state.frame.quarter + 3) % 4; clampFramePan(); invalidate(); };
  $('btnRotR').onclick = () => { state.frame.quarter = (state.frame.quarter + 1) % 4; clampFramePan(); invalidate(); };
  $('btnFrameReset').onclick = () => { Object.assign(state.frame, { rot: 0, quarter: 0, zoom: 1, panX: 0, panY: 0 }); syncControls(); invalidate(); };
  view.addEventListener('pointerdown', e => {
    if (!state.clip) return;
    if (state.tab === 'tab-stab' && state.stab.roiMode === 'tap') {
      const [ox, oy] = canvasToOut(e), M = state.plan.M.subarray(4 * currentIndex(), 4 * currentIndex() + 4);
      state.stab.roi = { x: M[0] * ox - M[1] * oy + M[2], y: M[1] * ox + M[0] * oy + M[3], r: 0.2 };
      state.stab.roiScreen = [e.clientX, e.clientY];
      updateReticle(); state.stab.on = true; analyse();
      return;
    }
    if (state.tab !== 'tab-frame') return;
    view.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    startGesture();
  });
  view.addEventListener('pointermove', e => {
    if (!gesture || !pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    const pts = [...pointers.values()], f = state.frame, r = view.getBoundingClientRect();
    if (pts.length >= 2 && gesture.d) {
      const d = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]), a = Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]);
      f.zoom = Math.max(1, Math.min(4, gesture.zoom * d / gesture.d));
      f.rot = Math.max(-45, Math.min(45, gesture.rot + (a - gesture.a) * 180 / Math.PI));
    } else {
      const dx = (pts[0][0] - gesture.pts[0][0]) / r.height, dy = (pts[0][1] - gesture.pts[0][1]) / r.height;
      const M = state.planRaw.M.subarray(0, 4); // framing-only map (same for every frame)
      f.panX = gesture.panX - (M[0] * dx - M[1] * dy);
      f.panY = gesture.panY - (M[1] * dx + M[0] * dy);
    }
    clampFramePan(); syncers.forEach(s => s()); invalidate();
  });
  view.addEventListener('pointerup', endPointer);
  view.addEventListener('pointercancel', endPointer);
  lookRows = LOOK_UI.map(([key, label]) => {
    if (!label) { const h = document.createElement('div'); h.className = 'section-label look-section'; h.textContent = key; $('lookSliders').appendChild(h); return null; }
    const row = document.createElement('div'); row.className = 'control-row look-row';
    row.innerHTML = `<div class="control-label"><span>${label}${LOOK_HINT[key] ? ' <button class="look-info" aria-label="What does this do?">ⓘ</button>' : ''}</span><b></b></div><div class="slider-wrap"><input type="range" min="-100" max="100" step="1" value="0" /></div>`;
    const info = row.querySelector('.look-info');
    if (info) info.onclick = () => toast(LOOK_HINT[key], 4200);
    const inp = row.querySelector('input'), b = row.querySelector('b');
    inp.addEventListener('input', () => {
      const L = editableLook();
      // Moving a slider while Off means "start from the clip as filmed": no preset, just this change.
      if (L.off) { L.off = false; L.preset = null; L.adj = {}; }
      L.adj[key] = parseInt(inp.value, 10) / 100; if (!L.adj[key]) delete L.adj[key];
      lookChanged();
    });
    // Double-tap to reset. Touch browsers don't fire dblclick on sliders, so time the taps ourselves.
    let lastTap = 0, lastX = 0;
    const reset = () => { const L = editableLook(); delete L.adj[key]; lookChanged(); };
    inp.addEventListener('pointerdown', e => {
      const now = performance.now();
      if (now - lastTap < 350 && Math.abs(e.clientX - lastX) < 40) { lastTap = 0; setTimeout(reset, 0); }
      else { lastTap = now; lastX = e.clientX; }
    });
    inp.addEventListener('dblclick', reset);
    $('lookSliders').appendChild(row);
    return { key, row, inp, b };
  }).filter(Boolean);
  document.querySelectorAll('#lookPresets .pill-btn').forEach(btn => btn.onclick = () => {
    const L = editableLook(), p = btn.dataset.preset;
    if (p === 'off') L.off = !L.off;
    else { L.preset = !L.off && L.preset === p ? null : p; L.off = false; }   // tap the lit one again to switch it off
    lookChanged();
  });
  $('btnLookReset').onclick = () => { const L = editableLook(); L.adj = {}; L.off = false; lookChanged(); toast('Sliders back to 0', 1200); };
  document.querySelectorAll('#speedGroup .pill-btn').forEach(b => b.onclick = () => setSpeed(parseFloat(b.dataset.speed)));
  $('smoothSlow').onchange = e => { state.smoothSlow = e.target.checked; updateSpeedInfo(); persist(); };
}

export { analyse, lookChanged, pills, setSpeed, setStabOn, speedLabel, speedSync, syncControls, syncLookUI, updateReticle, updateSpeedInfo, updateStabStatus };
