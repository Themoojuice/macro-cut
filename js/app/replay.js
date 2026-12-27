// MacroCut: Slow-motion replay: a moment that's over too fast to see (a jump) plays at its own speed, then again in slow
// motion, then the clip carries on. A replay sits on one frame, the moment itself: { t: that frame's time, before:
// seconds shown ahead of it, speed, deep: almost stop at the moment } in state.replays. js/core.js (withReplays) works
// out where it comes in; the preview (js/app/clip.js) and the export follow that. Like freezes, replays of parts you've
// cut away do nothing but are kept. Lives in the Speed tab; the timeline shows each one as a ↺ mark.
import { frameAt, outDuration } from '../core.js';
import { $, activeReplays, currentIndex, fmt, replayHere, replayPlan, state, toast } from './base.js';
import { dropReplay, pause, seek } from './clip.js';
import { renderSegments } from './timeline.js';

const last = { before: 0.5, speed: 0.25, deep: true };   // a new replay is set like the last one you changed
const NAMES = { 0.5: '½×', 0.25: '¼×', 0.125: '⅛×' };
const speedName = v => NAMES[v] || `${+v.toFixed(3)}×`;
const inKept = t => state.segments.some(s => t >= s.start - 1e-4 && t < s.end - 1e-4);
const changed = () => { dropReplay(); renderSegments(); };   // redraws the ↺ marks and this panel, and saves

function addReplay() {
  if (!state.clip) return;
  const t = state.clip.times[currentIndex()];
  if (!inKept(t)) { toast('Move the playhead into a part you\'re keeping first', 2200); return; }
  if (replayHere()) return;
  pause(); seek(t + 0.0005);
  state.replays.push({ t, ...last });
  changed();
  toast('↺ Plays normally, then again in slow motion. Press ▶ a little before it to see', 3200);
}
function removeReplay() {
  const r = replayHere(); if (!r) return;
  state.replays = state.replays.filter(x => x !== r);
  changed();
}
function set(k, v) {
  const r = replayHere(); if (!r) return;
  r[k] = last[k] = v;
  changed();
}

function renderReplay() {
  const pane = $('replayBox'); if (!pane) return;
  const r = state.clip ? replayHere() : null, all = state.clip ? activeReplays() : [];
  const btn = $('btnReplay');
  btn.disabled = !state.clip;
  btn.textContent = r ? '🗑️ Remove this replay' : '↺ Replay this moment';
  btn.classList.toggle('danger', !!r);
  $('replayEdit').style.display = r ? '' : 'none';
  if (r) {
    const el = $('replayBefore'); if (+el.value !== r.before) el.value = r.before;
    $('v-replayBefore').textContent = `${+r.before.toFixed(1)} s`;
    $('replayDeep').checked = r.deep !== false;
    document.querySelectorAll('#replaySpeeds .pill-btn').forEach(b => b.classList.toggle('active', Math.abs(+b.dataset.speed - r.speed) < 1e-6));
    // what the camera really caught of it: a jump can be over in two frames, whatever the speed
    const w = replayPlan().find(p => p.r === r), T = state.clip.times;
    const n = w ? Math.max(1, frameAt(T, w.end - 1e-3) - frameAt(T, w.start) + 1) : 0, f = Math.round(state.clip.fps);
    $('replayFrames').textContent = w ? `Your ${f} fps clip has ${n} real frames here${state.smoothSlow ? '; the ones between are made up from the motion' : ''}.${f <= 60 ? ' Filming at 120 fps catches more of a jump.' : ''}` : 'This moment is cut away, so it isn\'t replayed.';
  }
  const list = $('replayList'); list.innerHTML = '';
  for (const x of all) {
    const b = document.createElement('button');
    b.className = 'pill-btn' + (x === r ? ' active' : '');
    b.textContent = `↺ ${fmt(x.t)} · ${speedName(x.speed)}`;
    b.onclick = () => { pause(); seek(x.t + 0.0005); };
    list.appendChild(b);
  }
  list.style.display = all.length ? '' : 'none';
  const T = state.clip && state.clip.times;
  const add = all.length ? outDuration(state.segments, state.speed, state.freezes, T, all) - outDuration(state.segments, state.speed, state.freezes, T) : 0;
  $('replayInfo').textContent = !state.clip ? ''
    : all.length ? `${all.length} replay${all.length > 1 ? 's' : ''}, adding about ${add.toFixed(1)} s. Tap one to go to it. The sound is silent during a replay.`
    : 'Gone too fast to see? Put the playhead on the moment (−1 and +1 step one frame) and tap Replay. It plays normally, then again in slow motion, then the clip carries on.';
}

export function initReplay() {
  $('btnReplay').onclick = () => (replayHere() ? removeReplay() : addReplay());
  $('replayBefore').addEventListener('input', e => set('before', Math.round(parseFloat(e.target.value) * 10) / 10));
  $('replayDeep').onchange = e => set('deep', e.target.checked);
  document.querySelectorAll('#replaySpeeds .pill-btn').forEach(b => b.onclick = () => set('speed', parseFloat(b.dataset.speed)));
  renderReplay();
}

export { renderReplay, speedName };
