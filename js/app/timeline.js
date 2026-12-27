// MacroCut: Timeline: playhead, parts, trim handles, motion graph and focus heatmap.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { cloneLook } from '../look.js';
import { segmentAt } from '../core.js';
import { $, activeFreezes, activeReplays, fmt, freezeHere, invalidate, renderScope, replayHere, state, syncPartControls, toast } from './base.js';
import { renderFreeze } from './freeze.js';
import { renderReplay, speedName } from './replay.js';
import { pause, seek } from './clip.js';
import { clearUndo } from './stills.js';
import { scheduleSave } from './history.js';

// ───────────── timeline ─────────────
let segEl, track, playhead;   // set in initTimeline()
let lastActiveKey = '', lastFreezeKey = null, lastReplayKey = null;
// ── Zoom: pinch the timeline (ctrl + wheel on a computer) to spread a few seconds of a long clip across it; two
// fingers also slide it along. Everything on the timeline maps time ↔ position through the visible window.
const ZOOM_MIN_S = 1;
const win = { clip: null, t0: 0, t1: 0 };   // visible part of the clip, in seconds (t1 = 0: all of it)
function span() {
  if (win.clip !== state.clip) { win.clip = state.clip; win.t0 = win.t1 = 0; }   // new clip: see all of it
  const D = state.clip ? state.clip.duration : 0;
  return win.t1 > win.t0 ? [win.t0, win.t1] : [0, D];
}
const frac = t => { const [a, b] = span(); return (t - a) / ((b - a) || 1); };    // time → 0..1 across the track
const timeAt = f => { const [a, b] = span(); return a + f * (b - a); };
const zoomed = () => { span(); return win.t1 > win.t0; };
function setWindow(t0, t1) {
  const D = state.clip.duration, len = Math.max(Math.min(D, ZOOM_MIN_S), Math.min(D, t1 - t0));
  span();
  if (len >= D * 0.999) win.t0 = win.t1 = 0;
  else { win.t0 = Math.max(0, Math.min(D - len, t0)); win.t1 = win.t0 + len; }
  redrawWindow();
}
function redrawWindow() {
  layoutSegments(); updatePlayhead(true);
  if (state.analysis) drawHeatmap(); else clearHeatmap();
  drawMotionGraph(); renderZoomInfo();
}
function renderZoomInfo() {
  const b = $('zoomInfo'); if (!b) return;
  if (!state.clip || !zoomed()) { b.style.display = 'none'; return; }
  b.style.display = '';
  b.textContent = `🔍 ${(win.t1 - win.t0).toFixed(1)} s of ${fmt(state.clip.duration)} · see all`;
}
let lastHeadT = -1;
function updatePlayhead(windowMoved = false) {
  if (!state.clip) return;
  // the playhead moved (playing, seeking) past the edge of a zoomed-in view: turn the page so it stays in sight.
  // (Not when the fingers moved the view away from it.)
  const moved = state.mediaTime !== lastHeadT; lastHeadT = state.mediaTime;
  if (!windowMoved && moved && zoomed() && !trimDrag && !pinch && (state.mediaTime < win.t0 || state.mediaTime > win.t1)) {
    const len = win.t1 - win.t0; setWindow(state.mediaTime - 0.1 * len, state.mediaTime + 0.9 * len); return;
  }
  const f = frac(state.mediaTime), pct = `${Math.max(0, Math.min(100, f * 100))}%`, vis = f >= 0 && f <= 1 ? '' : 'none';
  playhead.style.left = pct; $('graphHead').style.left = pct; playhead.style.display = vis; $('graphHead').style.display = vis;
  const k = segmentAt(state.segments, state.mediaTime), key = `${k}/${state.segments.length}`;
  if (k >= 0 && key !== lastActiveKey && !trimDrag) { lastActiveKey = key; state.sel = k; renderSegments(); syncPartControls(); }
  const fz = freezeHere(), fkey = fz ? fz.t : -1;   // the playhead moved onto or off a freeze: the Speed tab shows it
  if (fkey !== lastFreezeKey) { lastFreezeKey = fkey; renderFreeze(); }
  const rp = replayHere(), rkey = rp ? rp.t : -1;
  if (rkey !== lastReplayKey) { lastReplayKey = rkey; renderReplay(); }
  $('curTime').textContent = fmt(state.mediaTime);
}
function renderSegments() {
  // one part left: its own settings become the whole clip's (there's no "this part" to edit any more)
  if (state.segments.length === 1) { const s = state.segments[0]; for (const k of ['look', 'speed', 'even']) if (s[k] != null) { state[k] = s[k]; delete s[k]; } }
  scheduleSave();
  segEl.innerHTML = '';
  const D = state.clip ? state.clip.duration : 0; if (!D) return;
  state.segments.forEach((seg, idx) => {
    const el = document.createElement('div');
    el.className = 'clip-segment' + (idx === state.sel ? ' selected' : '');
    const hl = document.createElement('div'), hr = document.createElement('div');
    hl.className = 'seg-handle left'; hr.className = 'seg-handle right';
    el.append(hl, hr);
    const tags = [];
    if (seg.look) tags.push('🎨');
    if (seg.even && seg.even.on) tags.push('☀');
    if (seg.speed != null) tags.push(`${+seg.speed.toFixed(2)}×`);
    if (tags.length) { const bd = document.createElement('span'); bd.className = 'seg-badge'; bd.textContent = tags.join(' '); el.appendChild(bd); }
    segEl.appendChild(el);
  });
  layoutSegments(); renderZoomInfo();
  renderScope(); renderFreeze(); renderReplay();
}
// Position the segment boxes without rebuilding them (rebuilding mid-drag used to drop the finger's handle).
function layoutSegments() {
  const D = state.clip ? state.clip.duration : 0; if (!D) return;
  [...segEl.children].forEach((el, idx) => {
    const seg = state.segments[idx]; if (!seg) return;
    el.style.left = `${frac(seg.start) * 100}%`;
    el.style.width = `${Math.max((frac(seg.end) - frac(seg.start)) * 100, 0.6)}%`;
    el.classList.toggle('selected', idx === state.sel);
  });
  layoutFreezeMarks(); layoutReplayMarks();
}
// Freeze frames: a ❄ mark on the timeline at each one that does something (inside a kept part).
function layoutFreezeMarks() {
  const box = $('freezeMarks'); if (!box) return;
  const all = state.clip ? activeFreezes() : [];
  while (box.children.length > all.length) box.lastChild.remove();
  while (box.children.length < all.length) { const m = document.createElement('div'); m.className = 'freeze-mark'; box.appendChild(m); }
  all.forEach((f, i) => {
    const el = box.children[i], x = frac(f.t);
    el.style.left = `${x * 100}%`; el.style.display = x >= 0 && x <= 1 ? '' : 'none';
    el.title = `Freeze: holds ${+f.secs.toFixed(1)} s`;
  });
}

// Slow-motion replays: a ↺ mark at each moment that's replayed.
function layoutReplayMarks() {
  const box = $('replayMarks'); if (!box) return;
  const all = state.clip ? activeReplays() : [];
  while (box.children.length > all.length) box.lastChild.remove();
  while (box.children.length < all.length) { const m = document.createElement('div'); m.className = 'replay-mark'; box.appendChild(m); }
  all.forEach((r, i) => {
    const el = box.children[i], x = frac(r.t);
    el.style.left = `${x * 100}%`; el.style.display = x >= 0 && x <= 1 ? '' : 'none';
    el.title = `Replay: again at ${speedName(r.speed)}`;
  });
}

// ── Trim by dragging: grab near any segment edge (no need to hit the small tab exactly). The edge follows the
// finger; slide the finger up off the timeline for fine control (up to 10× finer). The video shows the frame at
// the edge, and a bubble shows the time. Lifting the finger is one undo step.
const EDGE_GRAB_PX = 26, MIN_LEN = 0.15, SNAP_PX = 12;
// Once the shake measurement has scored every frame for sharpness (the coloured strip), a dragged edge snaps to where
// focus arrives (start edges) or leaves (end edges): the ends of runs of sharp frames, with a tick. Not while sliding
// up for fine control, so exact placing still works.
function focusEdges(left) {
  const a = state.analysis, T = state.clip.times, D = state.clip.duration;
  if (!a || !a.sharp || !a.ok) return [];
  const n = a.sharp.length, sorted = Array.from(a.sharp).sort((p, q) => p - q), ref = sorted[Math.floor(n * 0.9)] || 1;
  const good = i => a.ok[i] && a.sharp[i] / ref > 0.7;   // the strip's green
  const out = [];
  for (let i = 0; i < n;) {
    if (!good(i)) { i++; continue; }
    let j = i; while (j + 1 < n && good(j + 1)) j++;
    const s = T[i], e = j + 1 < n ? T[j + 1] : D;
    if (e - s >= 0.3) out.push(left ? s : e);
    i = j + 1;
  }
  return out;
}
function edgeNear(clientX) {
  const rect = track.getBoundingClientRect(), px = t => rect.left + frac(t) * rect.width;
  let best = null;
  state.segments.forEach((sg, idx) => {
    for (const left of [true, false]) {
      const d = Math.abs(clientX - px(left ? sg.start : sg.end));
      // ties (narrow parts, touching parts): prefer the selected part, then the edge on the side the finger is
      const bias = (idx === state.sel ? -3 : 0) + ((left ? clientX >= px(sg.start) : clientX <= px(sg.end)) ? -2 : 0);
      if (d <= EDGE_GRAB_PX && (!best || d + bias < best.score)) best = { idx, left, score: d + bias };
    }
  });
  return best;
}
let trimDrag = null, trimSeekQueued = false;
function trimBubble(show) {
  const b = $('trimBubble');
  if (!show || !trimDrag) { b.style.display = 'none'; return; }
  const sg = state.segments[trimDrag.idx], t = trimDrag.left ? sg.start : sg.end;
  const r = track.getBoundingClientRect(), sec = track.parentElement.getBoundingClientRect();
  b.style.display = 'block';
  const snapNote = trimDrag.snapAt != null ? ` · <b>${trimDrag.left ? 'sharp from here' : 'sharp until here'}</b>` : '';
  b.innerHTML = `${trimDrag.left ? 'Start' : 'End'} <b>${fmt(t)}</b> · part ${(sg.end - sg.start).toFixed(1)} s${snapNote}${trimDrag.fine > 1.5 ? ` · fine ×${Math.round(trimDrag.fine)}` : '<br><span>slide up for fine control</span>'}`;
  const x = r.left - sec.left + frac(t) * r.width, half = b.offsetWidth / 2 + 6;
  b.style.left = `${Math.max(half, Math.min(sec.width - half, x))}px`;
  segEl.querySelectorAll('.seg-handle.active').forEach(h => h.classList.remove('active'));
  const el = segEl.children[trimDrag.idx]; if (el) el.querySelector(trimDrag.left ? '.seg-handle.left' : '.seg-handle.right').classList.add('active');
}
function startTrim(ev, hit) {
  ev.preventDefault(); pause();
  const sg = state.segments[hit.idx];
  state.sel = hit.idx; layoutSegments(); syncPartControls();
  trimDrag = { id: ev.pointerId, idx: hit.idx, left: hit.left, x0: ev.clientX, y0: ev.clientY, t0: hit.left ? sg.start : sg.end, lastX: ev.clientX, t: hit.left ? sg.start : sg.end, fine: 1, atLimit: false, snaps: focusEdges(hit.left), snapAt: null };
  track.classList.add('trimming');
  try { track.setPointerCapture(ev.pointerId); } catch (e) { /* fine */ }
  try { navigator.vibrate && navigator.vibrate(8); } catch (e) { /* not allowed */ }
  seek(trimDrag.left ? trimDrag.t : trimDrag.t - 0.01); trimBubble(true);
}
function moveTrim(e) {
  const d = trimDrag; if (!d || e.pointerId !== d.id) return;
  const rect = track.getBoundingClientRect(), D = state.clip.duration, [a0, a1] = span(), perPx = (a1 - a0) / rect.width;
  // fine control: the further above the timeline the finger is, the slower the edge moves
  const up = Math.max(0, rect.top - e.clientY);
  d.fine = Math.min(10, 1 + up / 30);
  d.t += (e.clientX - d.lastX) * perPx / d.fine; d.lastX = e.clientX;
  const sg = state.segments[d.idx];
  let lo, hi;
  if (d.left) { lo = d.idx > 0 ? state.segments[d.idx - 1].end : 0; hi = sg.end - MIN_LEN; }
  else { lo = sg.start + MIN_LEN; hi = d.idx < state.segments.length - 1 ? state.segments[d.idx + 1].start : D; }
  const t = Math.max(lo, Math.min(hi, d.t)), hit = t !== d.t;
  if (hit && !d.atLimit) { try { navigator.vibrate && navigator.vibrate(15); } catch (er) { /* not allowed */ } }
  d.atLimit = hit; d.t = t;
  let snap = null;
  if (d.fine <= 1.5) for (const s of d.snaps) if (s >= lo && s <= hi && Math.abs(s - t) / perPx <= SNAP_PX && (snap == null || Math.abs(s - t) < Math.abs(snap - t))) snap = s;
  if (snap !== d.snapAt) { if (snap != null) { try { navigator.vibrate && navigator.vibrate(10); } catch (er) { /* not allowed */ } } d.snapAt = snap; }
  const v = snap != null ? snap : t;
  if (d.left) sg.start = v; else sg.end = v;
  layoutSegments(); trimBubble(true);
  if (!trimSeekQueued) { trimSeekQueued = true; requestAnimationFrame(() => { trimSeekQueued = false; if (trimDrag) { const s2 = state.segments[trimDrag.idx]; seek(trimDrag.left ? s2.start : s2.end - 0.01); } }); }
}
function endTrim(e) {
  const d = trimDrag; if (!d || (e && e.pointerId !== d.id)) return;
  trimDrag = null; track.classList.remove('trimming'); trimBubble(false);
  renderSegments(); invalidate(); clearUndo(); syncPartControls();
}

// Precise trimming: put the playhead on the exact frame (scrub, then −1 / +1 for single frames) and tap.
function trimHere(left) {
  if (!state.clip) return;
  const t = state.mediaTime, S = state.segments, D = state.clip.duration;
  let i = S.findIndex(s => t >= s.start && t <= s.end);
  if (i < 0) i = left ? S.findIndex(s => s.start > t) : S.map(s => s.end < t).lastIndexOf(true);   // in a cut-out gap: extend the neighbour
  if (i < 0) return;
  const sg = S[i];
  if (left) {
    const lo = i > 0 ? S[i - 1].end : 0;
    if (sg.end - t < MIN_LEN) return toast('That would leave almost nothing. Move the playhead earlier', 1800);
    sg.start = Math.max(lo, t);
  } else {
    const hi = i < S.length - 1 ? S[i + 1].start : D;
    if (t - sg.start < MIN_LEN) return toast('That would leave almost nothing. Move the playhead later', 1800);
    sg.end = Math.min(hi, t);
  }
  state.sel = i; renderSegments(); invalidate(); clearUndo(); syncPartControls();
  toast(`${left ? 'Starts' : 'Ends'} at ${fmt(left ? sg.start : sg.end)}`, 1200);
}

// Raw vs stabilised camera path (horizontal + vertical), so you can see what the analysis found.
function drawMotionGraph() {
  const wrap = $('graphWrap'), p = state.plan && state.plan.paths;
  if (!p || !state.clip) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  const c = $('motionGraph'), x = c.getContext('2d'), W = c.width, H = c.height, T = state.clip.times, D = state.clip.duration;
  x.clearRect(0, 0, W, H);
  const rows = [[p.rx, p.sx], [p.ry, p.sy]];
  rows.forEach(([raw, sm], r) => {
    const top = r * H / 2, hh = H / 2;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < raw.length; i++) { lo = Math.min(lo, raw[i], sm[i]); hi = Math.max(hi, raw[i], sm[i]); }
    const span = Math.max(hi - lo, 0.01), Y = v => top + 4 + (1 - (v - lo) / span) * (hh - 8);
    const line = (arr, col, w) => {
      x.beginPath(); x.strokeStyle = col; x.lineWidth = w;
      for (let i = 0; i < arr.length; i++) { const px = frac(T[i]) * W, py = Y(arr[i]); i ? x.lineTo(px, py) : x.moveTo(px, py); }
      x.stroke();
    };
    line(raw, '#6b7585', 1.5); line(sm, '#00d2d3', 2.5);
    x.fillStyle = '#8b95a5'; x.font = '18px sans-serif'; x.fillText(r ? '↕' : '↔', 6, top + 22);
  });
  x.strokeStyle = '#232934'; x.beginPath(); x.moveTo(0, H / 2); x.lineTo(W, H / 2); x.stroke();
}

// pinch: the time under the fingers' midpoint stays under it; the window scales with the fingers' spread
const touches = new Map();   // pointerId → x of fingers on the timeline
let pinch = null;
function startPinch() {
  const [x1, x2] = [...touches.values()], rect = track.getBoundingClientRect(), [a, b] = span();
  const f = ((x1 + x2) / 2 - rect.left) / rect.width;
  pinch = { dist: Math.max(20, Math.abs(x2 - x1)), len: b - a, at: a + f * (b - a) };
  pause();
}
function movePinch() {
  const [x1, x2] = [...touches.values()], rect = track.getBoundingClientRect();
  const f = ((x1 + x2) / 2 - rect.left) / rect.width, len = pinch.len * pinch.dist / Math.max(20, Math.abs(x2 - x1));
  setWindow(pinch.at - f * len, pinch.at - f * len + len);
}

function clearHeatmap() { const c = $('heatmap'); c.getContext('2d').clearRect(0, 0, c.width, c.height); }
function drawHeatmap() {
  const a = state.analysis, c = $('heatmap'), x = c.getContext('2d'); if (!a) return clearHeatmap();
  const n = a.sharp.length, sorted = Array.from(a.sharp).sort((p, q) => p - q), ref = sorted[Math.floor(n * 0.9)] || 1;
  x.clearRect(0, 0, c.width, c.height);
  const T = state.clip.times, D = state.clip.duration;
  for (let i = 0; i < n; i++) {
    const v = Math.min(1, a.sharp[i] / ref);
    x.fillStyle = !a.ok[i] ? '#ff4757' : v > 0.7 ? '#2ed573' : v > 0.45 ? '#ffa502' : '#ff4757';
    const x0 = frac(T[i]) * c.width, x1 = frac(i + 1 < n ? T[i + 1] : D) * c.width, hh = Math.max(3, v * c.height);
    if (x1 < 0 || x0 > c.width) continue;
    x.fillRect(x0, c.height - hh, Math.max(1, x1 - x0), hh);
  }
}

export function initTimeline() {
  // ───────────── timeline ─────────────
  segEl = $('segments');
  track = $('track');
  playhead = $('playhead');
  // two fingers on the timeline: pinch to zoom, slide to move along (runs before the one-finger handler below)
  track.addEventListener('pointerdown', ev => {
    if (!state.clip || ev.pointerType === 'mouse') return;
    touches.set(ev.pointerId, ev.clientX);
    if (touches.size === 2) { if (trimDrag) endTrim(); startPinch(); }
  }, true);
  track.addEventListener('pointermove', ev => { if (!touches.has(ev.pointerId)) return; touches.set(ev.pointerId, ev.clientX); if (pinch) movePinch(); }, true);
  const lift = ev => { touches.delete(ev.pointerId); if (touches.size < 2) pinch = null; };
  track.addEventListener('pointerup', lift, true); track.addEventListener('pointercancel', lift, true);
  track.addEventListener('wheel', ev => {   // computer: ctrl + wheel (or a trackpad pinch) zooms, shift + wheel slides
    if (!state.clip || !(ev.ctrlKey || ev.shiftKey)) return;
    ev.preventDefault();
    const [a, b] = span(), rect = track.getBoundingClientRect(), f = (ev.clientX - rect.left) / rect.width, at = a + f * (b - a);
    if (ev.shiftKey && !ev.ctrlKey) { const dt = (ev.deltaY || ev.deltaX) / rect.width * (b - a); setWindow(a + dt, b + dt); return; }
    const len = (b - a) * Math.exp(ev.deltaY * 0.004);
    setWindow(at - f * len, at - f * len + len);
  }, { passive: false });
  $('zoomInfo').onclick = () => { if (state.clip) setWindow(0, state.clip.duration); };
  track.addEventListener('pointerdown', ev => {
    if (!state.clip || pinch) return;
    const hit = edgeNear(ev.clientX);
    if (hit) return startTrim(ev, hit);
    pause();
    const rect = track.getBoundingClientRect();
    const scrub = x => { if (!pinch) seek(timeAt(Math.max(0, Math.min(1, (x - rect.left) / rect.width)))); };
    scrub(ev.clientX);
    track.setPointerCapture(ev.pointerId);
    const move = e => { if (e.pointerId === ev.pointerId) scrub(e.clientX); };
    const up = () => { track.removeEventListener('pointermove', move); track.removeEventListener('pointerup', up); track.removeEventListener('pointercancel', up); };
    track.addEventListener('pointermove', move); track.addEventListener('pointerup', up); track.addEventListener('pointercancel', up);
  });
  window.addEventListener('pointermove', moveTrim, true);
  window.addEventListener('pointerup', endTrim, true);
  window.addEventListener('pointercancel', endTrim, true);
  $('btnStartHere').onclick = () => trimHere(true);
  $('btnEndHere').onclick = () => trimHere(false);
  $('btnSplit').onclick = () => {
    if (!state.clip) return;
    const t = state.mediaTime, i = state.segments.findIndex(s => t > s.start + 0.1 && t < s.end - 0.1);
    if (i < 0) return toast('Move the playhead inside a segment first', 1800);
    const s = state.segments[i];
    const copy = x => { const o = { ...x }; if (x.look) o.look = cloneLook(x.look); return o; };
    state.segments.splice(i, 1, { ...copy(s), end: t }, { ...copy(s), start: t });
    state.sel = i + 1; renderSegments(); invalidate(); clearUndo(); syncPartControls();
    if (state.segments.length === 2) toast('Split. Look, Speed and evening out now change just the part under the playhead', 3200);
  };
  $('btnDelete').onclick = () => {
    if (state.segments.length <= 1) return toast('Split first, then delete the bad piece', 1800);
    state.segments.splice(state.sel, 1); state.sel = Math.max(0, state.sel - 1);
    seek(state.segments[state.sel].start); renderSegments(); invalidate(); clearUndo(); syncPartControls();
  };
  $('btnResetCuts').onclick = () => { if (!state.clip) return; state.segments = [{ start: 0, end: state.clip.duration }]; state.sel = 0; renderSegments(); invalidate(); clearUndo(); };
}

export { clearHeatmap, drawHeatmap, drawMotionGraph, renderSegments, updatePlayhead };
