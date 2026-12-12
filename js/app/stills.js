// MacroCut: Sharpest-shot stills (plain and stacked) and the automatic trim.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { decodeRange } from '../media.js';
import { Renderer } from '../gpu.js';
import { suggestCuts } from '../core.js';
import { frameInfo, stackStill } from '../engine.js';
import { $, LOST_ACCESS, currentIndex, currentM, fmt, invalidate, keptMask, lookAtTime, lostAccess, outputDims, planDirty, recompute, state, toast, video } from './base.js';
import { keepAwake, parkVideo, pause, seek } from './clip.js';
import { renderSegments } from './timeline.js';
import { analyse } from './controls.js';

// Wait for (or start) the shake/focus measurement that several tools rely on.
async function ensureAnalysis(why) {
  if (state.analysis) return true;
  if (!state.analysing) { toast(why, 2500); analyse(); }
  while (state.analysing) await new Promise(r => setTimeout(r, 200));
  return !!state.analysis;
}

// Find the sharpest, well-separated moments and render them as full-resolution stills.
let shotsBusy = false, shots = [];
// ── stills cards (plain or stacked) ──
const thumbOf = async blob => {
  const bmp = await createImageBitmap(blob);
  const tw = 360, th = Math.round(360 * bmp.height / bmp.width), c = document.createElement('canvas');
  c.width = tw; c.height = th; c.getContext('2d').drawImage(bmp, 0, 0, tw, th); bmp.close && bmp.close();
  return c;
};
async function renderShotCard(shot, prepend) {
  const grid = $('shotsGrid');
  const card = shot.card || document.createElement('div');
  card.className = 'shot'; card.innerHTML = '';
  shot.card = card;
  const after = await thumbOf(shot.blob), before = shot.before ? await thumbOf(shot.before) : null;
  let showing = 'after';
  const holder = document.createElement('div'); holder.style.position = 'relative'; holder.appendChild(after);
  const tag = document.createElement('span'); tag.className = 'shot-tag';
  if (before) {
    tag.textContent = `STACKED ×${shot.frames} · tap to compare`; holder.appendChild(tag);
    holder.onclick = () => {
      showing = showing === 'after' ? 'before' : 'after';
      holder.replaceChild(showing === 'after' ? after : before, holder.firstChild);
      tag.textContent = showing === 'after' ? `STACKED ×${shot.frames} · tap to compare` : 'SINGLE FRAME · tap to compare';
      tag.classList.toggle('before', showing === 'before');
    };
  } else {
    holder.title = 'Show this moment';
    holder.onclick = () => { $('shotsSheet').classList.remove('open'); seek(shot.t + 0.0005); };
  }
  const row = document.createElement('div'); row.className = 'shot-row';
  row.innerHTML = `<span>${fmt(shot.t)}</span>`;
  const btns = document.createElement('div'); btns.className = 'shot-btns';
  if (!before) {
    const st = document.createElement('button'); st.className = 'ghost'; st.textContent = '📚 Stack';
    st.onclick = () => stackShot(shot);
    btns.appendChild(st);
  }
  const sv = document.createElement('button'); sv.textContent = 'Save'; sv.onclick = () => download(shot.blob, shot.name);
  btns.appendChild(sv); row.appendChild(btns);
  card.append(holder, row);
  if (!card.parentNode) { if (prepend) grid.prepend(card); else grid.appendChild(card); }
}
async function stackShot(shot) {
  if (shotsBusy || !state.clip) return toast('One thing at a time: wait for the current stills job', 2000);
  shotsBusy = true;
  const msg = $('shotsMsg'), c = state.clip, i = shot.i;
  let prog = null;
  if (shot.card) { prog = document.createElement('div'); prog.className = 'shot-prog'; prog.textContent = 'Stacking…'; shot.card.appendChild(prog); }
  msg.textContent = 'Stacking: lining up the frames around this moment…';
  const resume = await parkVideo(), awake = await keepAwake();
  try {
    if (planDirty) recompute();
    const [w, h] = outputDims(4320);
    const res = await stackStill(c, i, {
      M: Array.from(state.plan.M.subarray(4 * i, 4 * i + 4)), look: lookAtTime(c.times[i]), outW: w, outH: h,
      onProgress: p => { const t = `Stacking… ${Math.round(p * 100)}%`; msg.textContent = t; if (prog) prog.textContent = t; },
    });
    if (!res) return;
    Object.assign(shot, { blob: res.blob, before: res.before, frames: res.frames, name: shot.name.replace(/\.png$/, '') + '_stacked.png' });
    if (!shots.includes(shot)) shots.unshift(shot);
    await renderShotCard(shot, true);
    $('btnShotsSaveAll').style.display = '';
    msg.textContent = `Stacked ${res.frames} frames into one ${w}×${h} still. Tap the picture to compare with the single frame.`;
  } catch (e) { console.error(e); msg.textContent = lostAccess(e) ? LOST_ACCESS : 'Couldn\'t stack: ' + e.message; if (prog) prog.remove(); }
  finally { awake(); await resume(); shotsBusy = false; }
}

// ───────────── auto-trim ─────────────
let undoSegs = null;
function clearUndo() { undoSegs = null; $('btnAutoTrim').textContent = '✨ Cut out the blurry & searching bits'; }

const stem = () => (state.clip.name || 'clip').replace(/\.[^.]+$/, '');
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

export function initStills() {
  // ───────────── stills ─────────────
  $('btnStill').onclick = () => { if (!state.clip) return; pause(); $('shotsSheet').classList.add('open'); };
  $('btnShotsClose').onclick = () => { if (!shotsBusy) $('shotsSheet').classList.remove('open'); };
  $('shotsSheet').addEventListener('click', e => { if (e.target === $('shotsSheet') && !shotsBusy) $('shotsSheet').classList.remove('open'); });
  $('btnThisFrame').onclick = async () => {
    const [w, h] = outputDims(4320);
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const R = new Renderer(c); R.setSize(w, h);
    const m = currentM();
    R.upload(video, state.previewInfo, Math.hypot(m[0], m[1]) * state.previewInfo.dispH / h > 1.25);
    R.render(m, lookAtTime(state.mediaTime), { pxScale: 1, raw: state.compare });
    const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/png' }) : await new Promise(r => c.toBlob(r, 'image/png'));
    R.dispose();
    download(blob, `MacroCut_${stem()}_${fmt(state.mediaTime).replace(/[:.]/g, '-')}.png`);
    toast(`Saved ${w}×${h} still`, 1800);
  };
  $('btnFindBest').onclick = async () => {
    if (shotsBusy || !state.clip) return;
    shotsBusy = true; $('btnShotsSaveAll').style.display = 'none';
    const grid = $('shotsGrid'), msg = $('shotsMsg');
    grid.innerHTML = ''; shots = [];
    try {
      msg.textContent = 'Measuring focus across the clip first…';
      if (!await ensureAnalysis('Measuring focus across the clip…')) { msg.textContent = 'Couldn\'t measure the clip.'; return; }
      if (planDirty) recompute();
      const c = state.clip, a = state.analysis, kept = keptMask(), T = c.times;
      const total = state.segments.reduce((x, sg) => x + sg.end - sg.start, 0);
      const gap = Math.max(0.6, total / 12);
      const cand = [...T.keys()].filter(i => kept[i]).sort((i, j) => a.sharp[j] - a.sharp[i]);
      const picks = [];
      for (const i of cand) { if (picks.every(j => Math.abs(T[i] - T[j]) >= gap)) picks.push(i); if (picks.length === 6) break; }
      picks.sort((i, j) => i - j);
      const [w, h] = outputDims(4320);
      const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
      const resume = await parkVideo(), awake = await keepAwake();
      const R = new Renderer(cv); R.setSize(w, h);
      try {
        for (let n = 0; n < picks.length; n++) {
          const i = picks[n], ts = Math.round(T[i] * 1e6);
          msg.textContent = `Rendering sharpest shots… ${n + 1}/${picks.length}`;
          let got = false;
          await decodeRange(c, { fromUs: ts, toUs: ts, onFrame: f => {
            if (!got && f.timestamp === ts) {
              const info = frameInfo(c, f), m = state.plan.M.subarray(4 * i, 4 * i + 4);
              R.upload(f, info, Math.hypot(m[0], m[1]) * info.dispH / h > 1.25); R.render(m, lookAtTime(T[i]), { pxScale: 1 }); got = true;
            }
            f.close();
          } });
          if (!got) continue;
          const blob = cv.convertToBlob ? await cv.convertToBlob({ type: 'image/png' }) : await new Promise(r => cv.toBlob(r, 'image/png'));
          const shot = { i, t: T[i], blob, name: `MacroCut_${stem()}_${fmt(T[i]).replace(/[:.]/g, '-')}.png` };
          shots.push(shot);
          await renderShotCard(shot, false);
        }
      } finally { R.dispose(); awake(); await resume(); }
      msg.textContent = shots.length ? `${shots.length} sharpest moments (${w}×${h}). Tap a picture to jump to it; 📚 Stack combines nearby frames for more in focus.` : 'No frames found.';
      if (shots.length) $('btnShotsSaveAll').style.display = '';
    } catch (e) { console.error(e); msg.textContent = lostAccess(e) ? LOST_ACCESS : 'Couldn\'t make the stills: ' + e.message; }
    finally { shotsBusy = false; }
  };
  $('btnStackHere').onclick = () => {
    if (!state.clip) return;
    const i = currentIndex();
    stackShot({ i, t: state.clip.times[i], name: `MacroCut_${stem()}_${fmt(state.clip.times[i]).replace(/[:.]/g, '-')}.png` });
  };
  $('btnShotsSaveAll').onclick = async () => {
    const files = shots.map(x => new File([x.blob], x.name, { type: 'image/png' }));
    try { if (navigator.canShare && navigator.canShare({ files })) { await navigator.share({ files, title: 'MacroCut stills' }); return; } }
    catch (e) { if (e.name === 'AbortError') return; }
    for (const x of shots) { download(x.blob, x.name); await new Promise(r => setTimeout(r, 400)); }
  };
  $('btnAutoTrim').onclick = async () => {
    if (!state.clip) return;
    const btn = $('btnAutoTrim');
    if (undoSegs) {
      state.segments = undoSegs; undoSegs = null; state.sel = 0;
      btn.textContent = '✨ Cut out the blurry & searching bits'; renderSegments(); invalidate(); return;
    }
    pause();
    if (!await ensureAnalysis('Measuring focus and camera movement first…')) return;
    const a = state.analysis, T = state.clip.times;
    const segs = suggestCuts(T, a.sharp, a.ok, a.C);
    undoSegs = state.segments.map(x => ({ ...x }));
    state.segments = segs; state.sel = 0; renderSegments(); invalidate(); seek(segs[0].start);
    const kept = segs.reduce((x, sg) => x + sg.end - sg.start, 0);
    btn.textContent = '↩ Undo auto-cut';
    toast(`Kept the good ${kept.toFixed(1)} s of ${state.clip.duration.toFixed(1)} s (${segs.length} part${segs.length > 1 ? 's' : ''}). Adjust with the handles if you like.`, 4000);
  };
}

export { clearUndo, download, ensureAnalysis, stem, undoSegs };
