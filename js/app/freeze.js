// MacroCut: Freeze frames: hold one moment of the clip still for a few seconds in the export (the spider caught
// mid-jump, a good look at the eyes). A freeze sits on one frame of the clip: { t: that frame's time, secs } in
// state.freezes. Playing across it in the preview stops on that frame for its length, then carries on; the export
// holds the frame (silent there, like a slowed part). Freezes in parts you've cut away do nothing but are kept, so
// putting the part back brings them back. Lives in the Speed tab; the timeline shows each one as a ❄ mark.
import { $, activeFreezes, currentIndex, fmt, freezeHere, state, toast } from './base.js';
import { pause, seek } from './clip.js';
import { renderSegments } from './timeline.js';

const MIN_S = 0.2, MAX_S = 6;
let lastSecs = 1;   // a new freeze gets the length you last chose
const secsLabel = s => `${+s.toFixed(1)} s`;
const inKept = t => state.segments.some(s => t >= s.start - 1e-4 && t < s.end - 1e-4);

const changed = () => renderSegments();   // redraws the ❄ marks and this panel, and saves

function addFreeze() {
  if (!state.clip) return;
  const t = state.clip.times[currentIndex()];
  if (!inKept(t)) { toast('Move the playhead into a part you\'re keeping first', 2200); return; }
  if (freezeHere()) return;
  pause(); seek(t + 0.0005);   // sit exactly on the frame that will be held
  state.freezes.push({ t, secs: lastSecs });
  changed();
  toast(`❄ This frame holds for ${secsLabel(lastSecs)} in the export`, 1800);
}
function removeFreeze() {
  const f = freezeHere(); if (!f) return;
  state.freezes = state.freezes.filter(x => x !== f);
  changed();
}
function setSecs(v) {
  const f = freezeHere(); if (!f) return;
  f.secs = lastSecs = Math.min(MAX_S, Math.max(MIN_S, Math.round(v * 10) / 10));
  changed();
}

function renderFreeze() {
  const pane = $('freezeBox'); if (!pane) return;
  const f = state.clip ? freezeHere() : null, all = state.clip ? activeFreezes() : [];
  const btn = $('btnFreeze');
  btn.disabled = !state.clip;
  btn.textContent = f ? '🗑️ Remove this freeze' : '❄ Freeze this frame';
  btn.classList.toggle('danger', !!f);
  $('freezeEdit').style.display = f ? '' : 'none';
  if (f) {
    const el = $('freezeSecs'); if (+el.value !== f.secs) el.value = f.secs;
    $('v-freezeSecs').textContent = secsLabel(f.secs);
    document.querySelectorAll('#freezeLens .pill-btn').forEach(b => b.classList.toggle('active', Math.abs(+b.dataset.secs - f.secs) < 1e-6));
  }
  const list = $('freezeList'); list.innerHTML = '';
  for (const x of all) {
    const b = document.createElement('button');
    b.className = 'pill-btn' + (x === f ? ' active' : '');
    b.textContent = `❄ ${fmt(x.t)} · ${secsLabel(x.secs)}`;
    b.onclick = () => { pause(); seek(x.t + 0.0005); };
    list.appendChild(b);
  }
  list.style.display = all.length ? '' : 'none';
  const add = all.reduce((s, x) => s + x.secs, 0);
  $('freezeInfo').textContent = !state.clip ? ''
    : all.length ? `${all.length} freeze${all.length > 1 ? 's' : ''}, adding ${secsLabel(add)}. Tap one to go to it. The sound is silent while a frame is held.`
    : 'Hold one moment still for a few seconds in the export: put the playhead on the frame and tap Freeze. Playing past it here pauses on it for the same time.';
}

export function initFreeze() {
  $('btnFreeze').onclick = () => (freezeHere() ? removeFreeze() : addFreeze());
  $('freezeSecs').addEventListener('input', e => setSecs(parseFloat(e.target.value)));
  document.querySelectorAll('#freezeLens .pill-btn').forEach(b => b.onclick = () => setSecs(parseFloat(b.dataset.secs)));
  renderFreeze();
}

export { renderFreeze };
