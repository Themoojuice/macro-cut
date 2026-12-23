// MacroCut: Tabs and the Steady / Frame / Look / Speed controls.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { buildLookPanel, lookChanged, lookTabShown, syncLookUI } from './lookpanel.js';
import { clampPan, conformRate } from '../core.js';
import { analyseClip } from '../engine.js';
import { $, LEVELS, LOST_ACCESS, activeSeg, anySlow, applyPreviewRate, currentIndex, darkMode, draw, editableLook, effLook, effSpeed, evenSwing, evenUsable, invalidate, lostAccess, outAspect, partMode, persist, progress, recompute, renderScope, requestDraw, srcAspect, state, stripesFound, stripesOn, toast, view } from './base.js';
import { keepAwake, parkVideo, updateStabChip, uploadVideo } from './clip.js';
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

// other parts' controls that follow the state (e.g. best bits), refreshed with these
function onSync(f) { syncers.push(f); }
function syncControls() {
  syncers.forEach(f => f());
  $('stabRot').checked = state.stab.rotation; $('stabZoom').checked = state.stab.zoom;
  $('stabOn').checked = state.stab.on;
  pills('stabLevel', 'level', state.stab.level); pills('roiMode', 'roi', state.stab.roiMode);
  $('levelDesc').textContent = LEVELS[state.stab.level].desc;
  pills('aspectGroup', 'aspect', state.frame.aspect);
  syncLookUI(); speedSync(); renderScope();
  $('smoothSlow').checked = state.smoothSlow;
  updateStabStatus(); syncStripes();
}

// ───────────── flicker stripes (Look tab) and black background (Stabilise tab) ─────────────
// Where stripes drift, in words: the model's phase runs along the sensor's rows (u); which way that is on screen
// depends on how the clip is turned.
function stripesWords(b) {
  const n = Math.max(1, Math.round(b.F * 2) / 2), dir = ['up', 'left', 'down', 'right'][((b.nu > 0 ? 0 : 2) + (b.q & 1 ? (b.q === 1 ? 3 : 1) : b.q)) % 4];
  const sideways = (b.q & 1) === 1;
  return `${n % 1 ? n.toFixed(1) : n} across the picture${sideways ? ' (sideways: the phone was upright)' : ''}, drifting ${dir} ${Math.abs(b.nu) < 1 ? 'slowly' : `about ${Math.round(Math.abs(b.nu))} times a second`}, about ±${Math.max(1, Math.round(b.depth * 100))}% deep`;
}
function syncStripes() {
  const box = $('stripesBox');
  if (!state.clip) { box.style.display = 'none'; return; }
  box.style.display = 'flex';
  const a = state.analysis, b = a && a.band, found = stripesFound();
  box.classList.toggle('found', found);
  $('stripesRow').style.display = found ? '' : 'none';
  $('stripesStrRow').style.display = found && stripesOn() ? '' : 'none';
  $('stripesOn').checked = stripesOn();
  $('stripesStr').value = state.deband.strength; $('v-stripesStr').textContent = `${Math.round(state.deband.strength * 100)}%`;
  const measured = a && !a.old;
  $('btnStripesCheck').style.display = state.analysing || measured ? 'none' : '';
  $('btnStripesCheck').textContent = a && a.old ? '🔍 Measure again to check for flicker stripes' : '🔍 Check this clip for flicker stripes';
  let msg;
  if (state.analysing) msg = 'Measuring the clip… (stripes are looked for at the same time as the shake)';
  else if (!measured) msg = 'A torch or LED lamp that flickers can leave dark bands that roll up or down the picture. MacroCut can find them and take them out; it measures the clip first (about as long as the clip plays).';
  else if (found) msg = `${stripesOn() ? '✓ Removing' : 'Found'} stripes from a flickering light: ${stripesWords(b)}. ${stripesOn() ? 'Gone from the preview and the export (❖ shows them). ' : ''}Strength 100% is what was measured.`;
  else msg = 'No flicker stripes found in this clip.';
  $('stripesInfo').textContent = msg;
  const show = !!(a && a.glow);
  $('darkRow').style.display = show ? '' : 'none';
  $('stabDark').checked = darkMode();
}

function updateStabStatus() {
  const el = $('stabStatus'), a = state.analysis, p = state.plan, st = state.stab;
  if (!p && state.clip) return;
  $('stabSub').textContent = st.on ? `On · ${LEVELS[st.level].label}` : 'Off';
  if (state.analysing) return;
  if (!state.clip) { el.textContent = 'Open a clip, then switch this on.'; return; }
  if (!st.on) { el.textContent = a ? 'Switch on to use the steadied version.' : 'Switch on to steady the shake. The first time, it measures the shake in your clip (takes about as long as the clip).'; return; }
  if (!a) { el.textContent = ''; return; }
  const parts = [darkMode() ? `<b>✓ Steadied on a black background</b> · ${state.joins ? 'holds the glow in one place (soft joins: each dissolve lands it on itself)' : 'follows the glow'}, no zoom-in; the clip's edges fade into the black.` : `<b>✓ Steadied</b> · zoomed in ${Math.round(p.cropPct)}% to hide the moving edges.`];
  const weak = a.ok.reduce((s, v) => s + (v ? 0 : 1), 0);
  if (weak > a.ok.length * 0.02 && !darkMode()) parts.push('Some blurry moments couldn\'t be measured; they\'re smoothed over.');
  if (p.limitedFrames > a.ok.length * 0.1) parts.push(darkMode() ? '<span class="warn">It swings a lot in places, so those bits follow it more closely.</span>' : `<span class="warn">Your camera moved a lot in places, so those bits are a little less steady.${st.level !== 'max' ? ' Max (or more zoom-in) helps.' : ''}</span>`);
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
  syncStripes();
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
      const secs = ((performance.now() - t0) / 1000).toFixed(0), sw = evenUsable() && !state.even.on ? evenSwing() : null;
      const sf = (stripesFound() ? ' Flicker stripes found and removed (Look tab).' : '') + (sw && Math.max(sw.range, sw.jump) >= 0.25 ? ` The brightness changes by ${Math.max(sw.range, sw.jump).toFixed(1)} stops: Even out brightness (Look tab) can fix that.` : '');
      toast(state.stab.on ? `✓ Steadied (${secs} s).${sf} Tap ❖ to compare before/after` : `✓ Clip measured (${secs} s).${sf}`, sf ? 5000 : 3500);
    } else if (state.stab.on && !state.analysis) { state.stab.on = false; }
  } catch (e) {
    console.error(e); toast(lostAccess(e) ? LOST_ACCESS : 'Couldn\'t measure the shake: ' + e.message, 6000);
    if (!state.analysis) state.stab.on = false;
  }
  state.analysing = null; progress(null); awake();
  syncControls(); invalidate(); updateStabChip(); drawMotionGraph();
  await resume();
  uploadVideo(); draw();   // the preview frame again, now without the stripes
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
// The Look tab lives in lookpanel.js (Look v3).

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
  // every frame once: at this speed the clip's real frames per second land on a standard frame rate
  const cr = sp < 0.999 ? conformRate(sp, f) : null;
  if (cr) {
    const fpsSet = state.exp.fps;
    msg = `<span class="good">Every frame once.</span> ${who} at ${cr} frames per second with every real frame of your clip shown once: nothing made up, nothing repeated.`
      + (fpsSet !== 'auto' && +fpsSet !== cr ? ` <span class="warn">Export's frame rate is set to ${fpsSet}; set it to Auto or ${cr} for this.</span>` : '');
  }
  if (anySlow()) msg += ' In the export, parts at other speeds are silent; the rest keeps its sound.';
  el.innerHTML = msg;
  // chips: the speeds that give every frame once at a standard frame rate, for this clip
  const box = $('conformGroup'); box.innerHTML = '';
  for (const t of [24, 30]) {
    const v = Math.round(t / f * 100) / 100;
    if (!(v < 0.999 && v >= 0.1) || !conformRate(v, f)) continue;
    const bt = document.createElement('button'); bt.className = 'pill-btn' + (Math.abs(sp - v) < 1e-6 ? ' active' : '');
    bt.textContent = `🎞 ${v}× · every frame once (${conformRate(v, f)} fps)`;
    bt.onclick = () => { if (state.exp.fps !== 'auto') { state.exp.fps = 'auto'; persist(); } setSpeed(v); };
    box.appendChild(bt);
  }
}

export function initControls() {
  // ───────────── tabs ─────────────
  document.querySelectorAll('.dock-item').forEach(b => b.onclick = () => {
    document.querySelectorAll('.dock-item').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === b.dataset.tab));
    state.tab = b.dataset.tab; updateReticle(); lookTabShown();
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
  buildLookPanel();
  document.querySelectorAll('#speedGroup .pill-btn').forEach(b => b.onclick = () => setSpeed(parseFloat(b.dataset.speed)));
  $('smoothSlow').onchange = e => { state.smoothSlow = e.target.checked; updateSpeedInfo(); persist(); };
  // flicker stripes
  $('btnStripesCheck').onclick = () => { if (state.clip && !state.analysing) analyse(); };
  $('stripesOn').onchange = e => { state.deband.on = e.target.checked; scheduleSave(); syncStripes(); uploadVideo(); draw(); };
  $('stripesStr').addEventListener('input', e => { state.deband.strength = parseFloat(e.target.value); $('v-stripesStr').textContent = `${Math.round(state.deband.strength * 100)}%`; scheduleSave(); uploadVideo(); draw(); });
  $('stripesStr').addEventListener('dblclick', () => { state.deband.strength = 1; scheduleSave(); syncStripes(); uploadVideo(); draw(); });
  // black background
  $('stabDark').onchange = e => { state.stab.dark = e.target.checked; invalidate(); updateStabStatus(); updateStabChip(); persist(); };
}

export { analyse, lookChanged, onSync, pills, setSpeed, setStabOn, speedLabel, speedSync, syncControls, syncLookUI, syncStripes, updateReticle, updateSpeedInfo, updateStabStatus };
