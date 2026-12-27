// MacroCut: Undo / redo, saving edits per clip, and saved looks.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { defaultLook, cloneLook, normLook } from '../look.js';
import { bandToJSON, bandFromJSON } from '../band.js';
import { EV_N } from '../expo.js';
import { saveProject, saveFinding, deleteProject, savedLooks, setSavedLooks } from '../store.js';
import { SOUND_DEFAULTS } from '../sound.js';
import { $, EVEN_OFF, SPOT_OFF, finding, STORE, applyPreviewRate, effLook, invalidate, partMode, prefsJSON, setEditableLook, state, syncPartControls, toast } from './base.js';
import { dropReplay, pause, seek, updateStabChip, uploadVideo } from './clip.js';
import { renderSegments } from './timeline.js';
import { lookChanged, setStabOn, syncControls, syncLookUI } from './controls.js';
import { refreshSound, renderSound } from './sound.js';
import { clearUndo, undoSegs } from './stills.js';
import { syncBestBits } from './bestbits.js';

// ───────────── undo / redo ─────────────
// Snapshots of the edit (cuts, per-part look/speed, framing, look, speed, stabilise settings). Every edit already
// passes through scheduleSave(), so it notes a change; the snapshot is committed once the edit settles (no finger
// down, ~0.45 s quiet), so one slider drag or pinch = one undo step. The shake measurement itself is never undone.
const HIST_MAX = 100;
let histCur = null, undoStack = [], redoStack = [], histTimer = null, restoring = false, fingersDown = 0;
const replayList = list => (list || []).map(r => ({ t: r.t, before: r.before, speed: r.speed, deep: r.deep !== false }));
function editState() {
  const st = state.stab;
  return JSON.stringify({
    segments: state.segments.map(x => ({ start: x.start, end: x.end, speed: x.speed, look: x.look, even: x.even })),
    freezes: state.freezes.map(f => ({ t: f.t, secs: f.secs })),
    replays: replayList(state.replays),
    frame: state.frame, look: state.look, speed: state.speed, smoothSlow: state.smoothSlow,
    stab: { on: st.on, level: st.level, maxCrop: st.maxCrop, rotation: st.rotation, zoom: st.zoom, dark: st.dark },
    deband: state.deband,
    even: state.even, spot: state.spot,
    joins: state.joins,
    sound: state.sound,
  });
}
function resetHistory() { clearTimeout(histTimer); undoStack = []; redoStack = []; histCur = state.clip ? editState() : null; updateUndoButtons(); }
function noteEdit() {
  if (restoring || !state.clip) return;
  clearTimeout(histTimer); histTimer = setTimeout(commitEdit, 450);
}
function commitEdit() {
  clearTimeout(histTimer);
  if (!state.clip || histCur == null) return;
  if (fingersDown) { histTimer = setTimeout(commitEdit, 250); return; }
  const now = editState();
  if (now === histCur) return;
  undoStack.push(histCur); if (undoStack.length > HIST_MAX) undoStack.shift();
  redoStack = []; histCur = now; updateUndoButtons();
}
function describeChange(a, b) {
  const A = JSON.parse(a), B = JSON.parse(b), eq = k => JSON.stringify(A[k]) === JSON.stringify(B[k]), what = [];
  if (JSON.stringify([A.spot && A.spot.on && A.spot.tr]) !== JSON.stringify([B.spot && B.spot.on && B.spot.tr]) && eq('stab')) return 'light on the spider';
  if (!eq('segments')) {
    const sa = A.segments, sb = B.segments, cuts = sa.length !== sb.length || sa.some((x, i) => x.start !== sb[i].start || x.end !== sb[i].end);
    const differ = k => sa.some((x, i) => JSON.stringify(x[k]) !== JSON.stringify(sb[i][k]));
    what.push(cuts ? 'trim' : differ('look') ? 'look' : differ('even') ? 'even brightness' : 'speed');
  }
  if (!eq('freezes')) what.push('freeze frame');
  if (!eq('replays')) what.push('replay');
  if (!eq('frame')) what.push('framing'); if (!eq('look')) what.push('look'); if (!eq('stab')) what.push('stabilise');
  if (!eq('speed') || !eq('smoothSlow')) what.push('speed');
  if (!eq('deband')) what.push('flicker stripes');
  if (!eq('spot')) what.push('light on the spider');
  if (!eq('even')) what.push('even brightness');
  if (!eq('joins')) what.push('soft joins');
  if (!eq('sound')) what.push('sound');
  return [...new Set(what)].join(' + ') || 'edit';
}
function applyEditState(json) {
  const p = JSON.parse(json), wasOn = state.stab.on;
  restoring = true;
  try {
    state.segments = p.segments.map(x => { const o = { start: x.start, end: x.end }; if (x.speed != null) o.speed = x.speed; if (x.look) o.look = normLook(x.look); if (x.even) o.even = { ...EVEN_OFF, ...x.even }; return o; });
    state.sel = Math.min(state.sel, state.segments.length - 1);
    state.freezes = (p.freezes || []).map(f => ({ t: f.t, secs: f.secs }));
    state.replays = replayList(p.replays);
    state.frame = { ...p.frame }; state.look = normLook(p.look); state.speed = p.speed; state.smoothSlow = p.smoothSlow;
    Object.assign(state.stab, { dark: null }, p.stab);
    state.deband = { on: null, strength: 1, ...(p.deband || {}) };
    state.even = { ...EVEN_OFF, ...(p.even || {}) }; state.spot = { ...SPOT_OFF, ...(p.spot || {}) };
    state.joins = !!p.joins; syncBestBits();
    state.sound = { ...SOUND_DEFAULTS, ...(p.sound || {}) }; renderSound(); refreshSound();
    if (undoSegs) clearUndo();   // the auto-cut button's own one-shot undo is superseded
    renderSegments(); syncControls(); syncPartControls(); applyPreviewRate();
    if (state.stab.on !== wasOn) setStabOn(state.stab.on); else invalidate();
    updateStabChip(); syncLookUI(); uploadVideo();
    const t = state.mediaTime;
    if (!state.segments.some(s => t >= s.start && t <= s.end)) seek(state.segments[0].start);
  } finally { restoring = false; }
  histCur = editState();   // (not json: the same sliders in another order would count as a new edit, and undo would go round in circles)
  try { localStorage.setItem(STORE, prefsJSON()); } catch (e) { /* ignore */ }
  scheduleSave(); clearTimeout(histTimer);
}
function undo() {
  commitEdit();   // bank any edit still settling, so it's the one undone
  if (!undoStack.length) return toast('Nothing to undo', 1200);
  const prev = undoStack.pop(), label = describeChange(prev, histCur);
  redoStack.push(histCur); applyEditState(prev); updateUndoButtons();
  toast(`↶ Undid ${label}`, 1400);
}
function redo() {
  commitEdit();
  if (!redoStack.length) return toast('Nothing to redo', 1200);
  const next = redoStack.pop(), label = describeChange(histCur, next);
  undoStack.push(histCur); applyEditState(next); updateUndoButtons();
  toast(`↷ Redid ${label}`, 1400);
}
function updateUndoButtons() { $('btnUndo').disabled = !undoStack.length; $('btnRedo').disabled = !redoStack.length; }
const fingerUp = () => { fingersDown = Math.max(0, fingersDown - 1); };

// ───────────── saved edits ─────────────
let saveTimer = null;
function scheduleSave() {
  noteEdit();
  if (!state.clip || !state.key) return;
  clearTimeout(saveTimer); saveTimer = setTimeout(() => { saveTimer = null; doSave(); }, 900);
}
// An edit saves 0.9 s after the last change. Leaving MacroCut (switching apps, closing, reloading) or opening another
// clip inside that window saves it at once instead of losing it.
function flushSave() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; return doSave(); } }
function snapshot() {
  const a = state.analysis;
  let ana = null;
  if (a) {
    const C = new Float64Array(a.C.length * 4);
    a.C.forEach((m, i) => C.set(m, 4 * i));
    ana = { C, ok: a.ok, sharp: a.sharp, inliers: a.inliers, w: a.w, h: a.h, band: a.band ? bandToJSON(a.band) : null, glow: a.glow || null, frm: a.frm || null, ev: a.ev || null, evHdr: a.evHdr || 0 };
  }
  const st = state.stab;
  return {
    v: 1, savedAt: Date.now(), name: state.clip.name,
    segments: state.segments.map(x => ({ start: x.start, end: x.end, speed: x.speed, look: x.look ? cloneLook(x.look) : undefined, even: x.even ? { ...x.even } : undefined })),
    freezes: state.freezes.length ? state.freezes.map(f => ({ t: f.t, secs: f.secs })) : undefined,
    replays: state.replays.length ? replayList(state.replays) : undefined,
    frame: { ...state.frame }, look: cloneLook(state.look), speed: state.speed,
    stab: { on: st.on, level: st.level, maxCrop: st.maxCrop, rotation: st.rotation, zoom: st.zoom, roi: st.roi, roiMode: st.roiMode, dark: st.dark },
    deband: { ...state.deband },
    even: { ...state.even },
    spot: { ...state.spot },
    joins: state.joins || undefined,
    sound: { ...state.sound },
    inat: state.inat && state.inat.key === state.key ? { species: state.inat.species, place: state.inat.place, date: state.inat.date, label: state.inat.label } : undefined,
    analysis: ana,
  };
}
async function doSave() {
  if (state.noSave) return;   // a joined video's matching isn't part of the clip's own edit (js/app/batch.js)
  if (!state.clip || !state.key || state.analysing) { if (state.analysing) scheduleSave(); return; }
  try {
    const key = state.key, F = finding(), tr = state.spot.tr, snap = snapshot();
    // (no room for it? The edit itself is still saved; the light then has to be found again next time)
    if (F !== state.savedFinding) try { await saveFinding(key, F ? { ...F, tr } : null); if (state.key === key) state.savedFinding = F; } catch (e) { console.warn('the spider\'s light isn\'t saved', e); }
    await saveProject(key, snap);
    $('saveState').textContent = `✓ Saved on this phone at ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Open the same clip again to carry on.`;
  } catch (e) { $('saveState').textContent = `Couldn't save on this phone (${e.message}). Your edit still exports fine.`; }
}
function applyProject(p) {
  const D = state.clip.duration;
  const segs = (p.segments || []).filter(x => x.end > x.start && x.start < D).map(x => ({ ...x, end: Math.min(x.end, D) }));
  if (segs.length) state.segments = segs;
  for (const x of state.segments) { if (x.speed == null) delete x.speed; if (!x.look) delete x.look; else x.look = normLook(x.look); if (!x.even) delete x.even; else x.even = { ...EVEN_OFF, ...x.even }; }
  state.freezes = (p.freezes || []).filter(f => f && f.t >= 0 && f.t < D && f.secs > 0).map(f => ({ t: f.t, secs: Math.min(6, f.secs) }));
  state.replays = replayList((p.replays || []).filter(r => r && r.t >= 0 && r.t < D && r.speed > 0 && r.before > 0));
  if (p.frame) state.frame = { ...state.frame, ...p.frame };
  if (p.look) state.look = normLook(p.look);
  if (typeof p.speed === 'number') state.speed = p.speed;
  if (p.stab) Object.assign(state.stab, { dark: null }, p.stab);
  state.deband = { on: null, strength: 1, ...(p.deband || {}) };
  state.even = { ...EVEN_OFF, ...(p.even || {}) };
  // where the spider is only fits this very clip
  state.spot = { ...SPOT_OFF, ...(p.spot || {}) }; const F = p.found, okF = F && F.tr === state.spot.tr && F.i && F.raw && F.i.length === F.raw.length && F.i.every(i => i < state.clip.times.length);
  if (okF) { state.tracks.set(state.spot.tr, F); state.savedFinding = F; } else { state.lostSpot = state.spot.on; state.spot = { ...SPOT_OFF }; }
  state.joins = !!p.joins;
  if (p.sound) state.sound = { ...SOUND_DEFAULTS, ...p.sound };
  if (p.inat) state.inat = { ...p.inat, key: state.key };
  const a = p.analysis;
  if (a && a.C && a.C.length === state.clip.times.length * 4) {
    const C = []; for (let i = 0; i < a.C.length; i += 4) C.push([a.C[i], a.C[i + 1], a.C[i + 2], a.C[i + 3]]);
    // stripes and glow: measured by analyses from Dec 2026 on (older saves: Re-measure to get them)
    const glow = a.glow && a.glow.cx && a.glow.cx.length === state.clip.times.length ? a.glow : null;
    // framing (blown out, cut off by the frame): measured from best bits on (older saves: best bits measures again)
    const frm = a.frm && a.frm.length === state.clip.times.length * 5 ? a.frm : null;
    // brightness frame to frame: from 24 Dec 2026 on (older saves: Even out brightness measures again)
    const ev = a.ev && a.ev.length === state.clip.times.length * EV_N ? a.ev : null;
    state.analysis = { C, ok: a.ok, sharp: a.sharp, inliers: a.inliers, w: a.w, h: a.h, band: bandFromJSON(a.band), glow, frm, ev, evHdr: a.evHdr || 0, old: !a.glow };
  } else if (state.stab.on) state.stab.on = false;   // measurement missing: switch on again to re-measure
}

// ───────────── my looks ─────────────
function renderMyLooks() {
  const box = $('myLooks'); box.innerHTML = '';
  for (const [n, item] of savedLooks().entries()) {
    const b = document.createElement('button'); b.className = 'pill-btn'; b.textContent = item.name;
    let held = false, timer = null;
    b.onpointerdown = () => { held = false; timer = setTimeout(() => {
      held = true; const list = savedLooks(); list.splice(n, 1); setSavedLooks(list); renderMyLooks(); toast(`Deleted "${item.name}"`, 1800);
    }, 650); };
    b.onpointerup = b.onpointerleave = b.onpointercancel = () => clearTimeout(timer);
    b.onclick = () => {
      if (held) return;
      setEditableLook(normLook(item.look)); lookChanged();
      toast(`Applied "${item.name}"${partMode() ? ' to this part' : ''}`, 1500);
    };
    box.appendChild(b);
  }
  box.style.display = box.children.length ? '' : 'none';   // no saved looks: no gap above the Light sliders
}

export function initHistory() {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
  window.addEventListener('pagehide', () => { flushSave(); });
  $('btnUndo').onclick = undo;   $('btnRedo').onclick = redo;
  window.addEventListener('pointerdown', () => { fingersDown++; }, true);
  window.addEventListener('pointerup', fingerUp, true);   window.addEventListener('pointercancel', fingerUp, true);
  window.addEventListener('blur', () => { fingersDown = 0; });
  window.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.target.tagName === 'INPUT' && e.target.type === 'text') return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
  });
  $('btnStartOver').onclick = async () => {
    if (!state.clip) return;
    pause();
    try { await deleteProject(state.key); } catch (e) { /* nothing saved */ }
    state.segments = [{ start: 0, end: state.clip.duration }]; state.sel = 0; state.freezes = []; state.replays = []; dropReplay(); clearUndo();
    state.frame = { aspect: 'native', rot: 0, quarter: 0, zoom: 1, panX: 0, panY: 0 };
    state.look = defaultLook(); state.speed = 1; state.stab.on = false; state.stab.roi = null; state.stab.roiMode = 'all'; state.stab.dark = null;
    state.deband = { on: null, strength: 1 }; state.even = { ...EVEN_OFF }; state.spot = { ...SPOT_OFF }; state.joins = false; syncBestBits();
    state.sound = { ...state.sound, on: false, teachAt: null, bangs: state.sound.bangs === 'teach' ? 'auto' : state.sound.bangs };
    renderSegments(); syncControls(); updateStabChip(); invalidate(); renderSound(); refreshSound();
    toast('Started over. The shake measurement is kept, so switching Stabilise on is instant.', 3500);
  };
  $('btnSaveLook').onclick = () => { $('saveLookRow').style.display = 'flex'; $('lookName').value = ''; $('lookName').focus(); };
  $('btnSaveLookGo').onclick = () => {
    const name = $('lookName').value.trim() || `Look ${savedLooks().length + 1}`;
    const list = savedLooks().filter(x => x.name !== name);
    list.push({ name, look: { ...cloneLook(effLook()), off: false } }); setSavedLooks(list);
    $('saveLookRow').style.display = 'none'; renderMyLooks();
    toast(`Saved "${name}". Tap it on any clip to use it`, 2200);
  };
  $('lookName').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnSaveLookGo').click(); });
  renderMyLooks();
}

export { applyProject, flushSave, resetHistory, scheduleSave };
