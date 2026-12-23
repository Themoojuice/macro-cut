// MacroCut: Best bits — a short cut of a clip's good moments, joined with dissolves (core.js bestBits; the joins are
// drawn in the export, js/engine.js applyJoins). Part of the app; js/app.js runs initBestBits() with the others.
import { bestBits } from '../core.js';
import { $, JOIN_SECS, darkFound, invalidate, persist, state, syncPartControls, toast } from './base.js';
import { pause, seek, updateStabChip } from './clip.js';
import { renderSegments } from './timeline.js';
import { renderFreeze } from './freeze.js';
import { analyse, onSync, setStabOn, syncControls } from './controls.js';
import { clearUndo } from './stills.js';
import { scheduleSave } from './history.js';

const pct = x => `${Math.round(100 * x)}%`;
let lastInfo = '', infoClip = null;

// the length pills and the soft-joins switch, from the state
function syncBestBits() {
  if (!$('bbLen')) return;
  document.querySelectorAll('#bbLen .pill-btn').forEach(b => b.classList.toggle('active', +b.dataset.len === (state.exp.bbLen ?? 30)));
  $('softJoins').checked = !!state.joins;
  if (state.clip !== infoClip) { lastInfo = ''; infoClip = state.clip; }
  $('bbInfo').textContent = lastInfo;
}

async function makeBestBits() {
  if (!state.clip) return;
  pause();
  // framing (blown out, cut off by the frame) is measured with the shake from Dec 2026 on; older measurements redo it
  if (!state.analysis || !state.analysis.frm) {
    // wait for the measurement to finish all the way (it puts the playhead back where it was as its last step)
    if (!state.analysing) { toast('Measuring focus, framing and movement first…', 2500); state.analysis = null; await analyse(); }
    else while (state.analysing) await new Promise(r => setTimeout(r, 200));
    if (!state.analysis || !state.analysis.frm) return;
  }
  const a = state.analysis, T = state.clip.times, dark = darkFound();
  const want = state.exp.bbLen ?? 30, sp = state.speed || 1;
  // the cut's length on screen ≈ the clip time kept ÷ speed; aim the clip time at that
  const r = bestBits(T, a, { dark, target: want > 0 ? want * sp : 0 });
  const st = r.stats; infoClip = state.clip;
  if (!r.segments.length) {
    lastInfo = `Nothing here passed: ${pct(st.soft)} soft focus${st.cutOff ? `, ${pct(st.cutOff)} cut off by the frame` : ''}${st.blown ? `, ${pct(st.blown)} blown out` : ''}${st.sweep + st.lost ? `, ${pct(st.sweep + st.lost)} fast moves` : ''}.`;
    syncBestBits(); toast(lastInfo, 5000); return;
  }
  clearUndo();
  // a part's own look, speed or evening out carries over to the moments picked from it
  const old = state.segments;
  state.segments = r.segments.map(s => {
    const o = old.find(x => s.start >= x.start - 1e-4 && s.start < x.end - 1e-4), p = { start: s.start, end: s.end };
    if (o && o.look) p.look = o.look; if (o && o.speed != null) p.speed = o.speed; if (o && o.even) p.even = o.even;
    return p;
  });
  state.sel = 0;
  state.scope = 'all';   // a look or speed chosen now is for the whole cut, not just the part under the playhead
  // keep freezes that sit in the kept parts; hold the last frame for a second (the fade out runs over it)
  state.freezes = state.freezes.filter(f => state.segments.some(s => f.t >= s.start - 1e-4 && f.t < s.end - 1e-4));
  if (r.hold != null && !state.freezes.some(f => Math.abs(f.t - r.hold) < 1e-4)) state.freezes.push({ t: r.hold, secs: 1 });
  state.joins = true;
  // a black background: steady it, holding the subject in place so the dissolves line up (base.js planOpts)
  if (dark && !state.stab.on) setStabOn(true);
  const kept = state.segments.reduce((x, s) => x + s.end - s.start, 0), n = state.segments.length;
  const onScreen = kept / sp - (n - 1) * JOIN_SECS + 1;
  const out = [st.soft > 0.01 && `${pct(st.soft)} soft focus`, st.cutOff > 0.01 && `${pct(st.cutOff)} cut off by the frame`,
    st.blown > 0.01 && `${pct(st.blown)} blown out`, st.sweep + st.lost > 0.01 && `${pct(st.sweep + st.lost)} fast moves or lost track`].filter(Boolean);
  lastInfo = `Kept ${n} moment${n > 1 ? 's' : ''}, ${kept.toFixed(1)} s of the clip: about ${onScreen.toFixed(0)} s at ${sp === 1 ? 'normal speed' : `${sp}×`}, ending on a held frame.${out.length ? ` Left out: ${out.join(', ')}.` : ''} Look and Speed now change the whole cut. Undo puts your parts back.`;
  renderSegments(); renderFreeze(); syncControls(); syncPartControls(); syncBestBits(); updateStabChip(); invalidate(); seek(state.segments[0].start);
  scheduleSave();
  toast(`🎬 Best bits: ${n} moment${n > 1 ? 's' : ''}, about ${onScreen.toFixed(0)} s, joined with dissolves${dark ? ', held steady on the black' : ''}.`, 4500);
}

export function initBestBits() {
  $('btnBestBits').onclick = () => { makeBestBits().catch(e => { console.error(e); toast('Best bits failed: ' + e.message, 5000); }); };
  document.querySelectorAll('#bbLen .pill-btn').forEach(b => b.onclick = () => { state.exp.bbLen = +b.dataset.len; persist(); syncBestBits(); });
  $('softJoins').addEventListener('change', e => { state.joins = e.target.checked; updateStabChip(); invalidate(); scheduleSave(); });
  onSync(syncBestBits);
  syncBestBits();
}

export { makeBestBits, syncBestBits };
