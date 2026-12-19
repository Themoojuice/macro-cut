// MacroCut: Sharpest-shot stills (plain and stacked) and the automatic trim.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { decodeRange } from '../media.js';
import { Renderer } from '../gpu.js';
import { suggestCuts } from '../core.js';
import { frameInfo, stackStill } from '../engine.js';
import { $, LOST_ACCESS, currentIndex, currentM, darkMode, debandAt, debandFn, fmt, invalidate, keptMask, lookAtTime, lostAccess, outputDims, planDirty, recompute, state, toast, video } from './base.js';
import { keepAwake, parkVideo, pause, seek } from './clip.js';
import { renderSegments } from './timeline.js';
import { analyse } from './controls.js';
import { scheduleSave } from './history.js';
import { scoreAndKeep, scoreLookOf, showLeaderboard, showScoreCard, stackCount } from './stackgame.js';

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
  if (before && shot.score) {   // the score, tappable to see the card again
    const sb = document.createElement('button'); sb.type = 'button'; sb.className = `shot-score g-${shot.score.grade}`;
    sb.textContent = `${shot.score.total} · ${shot.score.grade}`; sb.title = 'Stack score';
    sb.onclick = ev => { ev.stopPropagation(); showScoreCard({ entry: { ...shot.scoreEntry, id: shot.scoreEntry && shot.scoreEntry.id }, score: shot.score }); };
    holder.appendChild(sb);
  }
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
  const pk = document.createElement('button'); pk.className = 'ghost pick' + (shot.picked ? ' on' : ''); pk.textContent = shot.picked ? '✓ Picked' : 'Pick';
  pk.title = 'Pick for the iNaturalist photos';
  pk.onclick = () => { shot.picked = !shot.picked; pk.classList.toggle('on', shot.picked); pk.textContent = shot.picked ? '✓ Picked' : 'Pick'; renderInat(); };
  btns.appendChild(pk);
  const sv = document.createElement('button'); sv.textContent = 'Save'; sv.onclick = () => download(shot.blob, shot.name);
  btns.appendChild(sv); row.appendChild(btns);
  card.append(holder, row);
  if (!card.parentNode) { if (prepend) grid.prepend(card); else grid.appendChild(card); }
}
// ── iNaturalist photo pack: the picked stills (or all of them) made 2048 px on the long side as JPEGs (the size
// iNaturalist shows), optionally labelled in the corner with the species (genus and species in italics), place and
// date; shared straight to the iNaturalist app where the phone can, otherwise saved. Species and date are kept with
// the clip's edit; the place is remembered for the next clip too.
const INAT_PX = 2048, PLACE_KEY = 'macrocut.inat.place';
function clipDate() {
  const t = state.clip && state.clip.file && state.clip.file.lastModified;
  return t ? new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '';
}
function inatState() {
  if (!state.inat || state.inat.key !== state.key) {
    let place = ''; try { place = localStorage.getItem(PLACE_KEY) || ''; } catch (e) { /* storage blocked */ }
    state.inat = { key: state.key, species: '', place, date: clipDate(), label: false };
  }
  return state.inat;
}
function renderInat() {
  const box = $('inatBox'), I = inatState();
  box.style.display = shots.length ? 'flex' : 'none';
  if (document.activeElement !== $('inatSpecies')) $('inatSpecies').value = I.species;
  if (document.activeElement !== $('inatPlace')) $('inatPlace').value = I.place;
  if (document.activeElement !== $('inatDate')) $('inatDate').value = I.date;
  $('inatLabelOn').checked = !!I.label;
  const n = shots.filter(s => s.picked).length;
  $('btnInatShare').style.display = canShareFiles() ? '' : 'none';
  $('btnInatSave').textContent = `💾 Save ${n || shots.length} photo${(n || shots.length) === 1 ? '' : 's'}`;
}
let shareOk = null;
function canShareFiles() {
  if (shareOk == null) {
    try { shareOk = !!(navigator.canShare && navigator.canShare({ files: [new File([new Uint8Array(4)], 'a.jpg', { type: 'image/jpeg' })] })); } catch (e) { shareOk = false; }
  }
  return shareOk;
}
// "Maratus volans ♀" → [["Maratus volans", italic], [" ♀", plain]]: scientific names in italics, the rest not
function nameParts(name) {
  const words = name.trim().split(/\s+/).filter(Boolean), out = [];
  words.forEach((w, k) => {
    const it = k < 3 && /^[A-Za-z][a-z-]*\.?$/.test(w) && !/^(sp|spp|cf|aff|nr|ssp|var)\.?$/i.test(w) && (k === 0 ? /^[A-Z]/.test(w) : /^[a-z]/.test(w));
    const last = out[out.length - 1], text = (k ? ' ' : '') + w;
    if (last && last[1] === it) last[0] += text; else out.push([text, it]);
  });
  return out;
}
function drawInatLabel(g, W, H, { species, place, date }) {
  const s = Math.min(W, H), pad = Math.round(s * 0.025), f1 = Math.round(s * 0.034), f2 = Math.round(s * 0.026);
  const family = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const lines = [];
  if (species.trim()) lines.push({ parts: nameParts(species), size: f1 });
  const sub = [place.trim(), date.trim()].filter(Boolean).join(' · ');
  if (sub) lines.push({ parts: [[sub, false]], size: f2 });
  if (!lines.length) return;
  const font = (sz, it) => `${it ? 'italic ' : ''}600 ${sz}px ${family}`;
  for (const L of lines) L.w = L.parts.reduce((a, [t, it]) => { g.font = font(L.size, it); return a + g.measureText(t).width; }, 0);
  const gap = Math.round(s * 0.008), boxW = Math.max(...lines.map(L => L.w)) + 2 * pad * 0.6;
  const boxH = lines.reduce((a, L) => a + L.size * 1.15, 0) + gap * (lines.length - 1) + pad * 0.8;
  const x0 = pad, y0 = H - pad - boxH;
  g.fillStyle = 'rgba(0,0,0,0.45)';
  if (g.roundRect) { g.beginPath(); g.roundRect(x0, y0, boxW, boxH, Math.round(s * 0.01)); g.fill(); } else g.fillRect(x0, y0, boxW, boxH);
  g.fillStyle = '#fff'; g.textBaseline = 'alphabetic';
  let y = y0 + pad * 0.4;
  for (const L of lines) {
    y += L.size * 1.15 - L.size * 0.2;
    let x = x0 + pad * 0.6;
    for (const [t, it] of L.parts) { g.font = font(L.size, it); g.fillText(t, x, y); x += g.measureText(t).width; }
    y += L.size * 0.2 + gap;
  }
}
async function inatJpeg(blob, label) {
  const bmp = await createImageBitmap(blob), k = Math.min(1, INAT_PX / Math.max(bmp.width, bmp.height));
  const W = Math.round(bmp.width * k), H = Math.round(bmp.height * k);
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, W, H); if (bmp.close) bmp.close();
  if (label) drawInatLabel(g, W, H, label);
  return c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: 0.92 }) : new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
}
async function inatPack() {
  const I = inatState(), use = shots.filter(s => s.picked).length ? shots.filter(s => s.picked) : shots;
  const base = (I.species.trim() || stem()).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'MacroCut';
  const files = [];
  for (const [k, shot] of use.entries()) {
    $('shotsMsg').textContent = `Making photos for iNaturalist… ${k + 1}/${use.length}`;
    const blob = await inatJpeg(shot.blob, I.label ? I : null);
    files.push(new File([blob], `${base}_${k + 1}.jpg`, { type: 'image/jpeg' }));
  }
  return files;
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
    const look = lookAtTime(c.times[i]);
    const res = await stackStill(c, i, {
      M: Array.from(state.plan.M.subarray(4 * i, 4 * i + 4)), look, scoreLook: scoreLookOf(look), outW: w, outH: h,
      deband: debandFn(), black: !!(state.analysis && state.stab.on && darkMode()),
      onProgress: p => { const t = `Stacking… ${Math.round(p * 100)}%`; msg.textContent = t; if (prog) prog.textContent = t; },
    });
    if (!res) return;
    Object.assign(shot, { blob: res.blob, before: res.before, frames: res.frames, name: shot.name.replace(/\.png$/, '') + '_stacked.png' });
    if (!shots.includes(shot)) shots.unshift(shot);
    await renderShotCard(shot, true);
    $('btnShotsSaveAll').style.display = '';
    msg.textContent = `Stacked ${res.frames} frames into one ${w}×${h} still. Tap the picture to compare with the single frame.`;
    // the game: score it, keep it, show the score card then the ranking
    msg.textContent += ' Scoring…';
    const sc = await scoreAndKeep(shot, res).catch(e => { console.error(e); return null; });
    msg.textContent = msg.textContent.replace(' Scoring…', '');
    if (sc) { shot.score = sc.score; shot.scoreEntry = sc.entry; await renderShotCard(shot, true); showScoreCard(sc); updateBoardBtn(); }
    else toast('This one couldn\'t be scored (no detail found in it)', 2500);
  } catch (e) { console.error(e); msg.textContent = lostAccess(e) ? LOST_ACCESS : 'Couldn\'t stack: ' + e.message; if (prog) prog.remove(); }
  finally { awake(); await resume(); shotsBusy = false; }
}

async function updateBoardBtn() {
  const n = await stackCount();
  $('btnBoard').textContent = n ? `🏆 Stack leaderboard (${n})` : '🏆 Stack leaderboard';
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
  $('btnStill').onclick = () => { if (!state.clip) return; pause(); renderInat(); $('shotsSheet').classList.add('open'); };
  const inatInput = (id, k) => $(id).addEventListener('input', () => {
    const I = inatState(), first = k === 'species' && !I.species && !I.label;
    I[k] = $(id).value;
    if (first && I.species) I.label = true;   // typing a species: label the photos (untick to leave them clean)
    if (k === 'place') { try { localStorage.setItem(PLACE_KEY, I.place); } catch (e) { /* storage blocked */ } }
    $('inatLabelOn').checked = !!I.label; scheduleSave();
  });
  inatInput('inatSpecies', 'species'); inatInput('inatPlace', 'place'); inatInput('inatDate', 'date');
  $('inatLabelOn').onchange = e => { inatState().label = e.target.checked; scheduleSave(); };
  $('btnInatSave').onclick = async () => {
    if (shotsBusy || !shots.length) return;
    shotsBusy = true;
    try { const files = await inatPack(); for (const f of files) download(f, f.name); $('shotsMsg').textContent = `Saved ${files.length} photo${files.length === 1 ? '' : 's'} for iNaturalist (${INAT_PX} px).`; }
    catch (e) { console.error(e); $('shotsMsg').textContent = 'Couldn\'t make the photos: ' + e.message; }
    finally { shotsBusy = false; }
  };
  $('btnInatShare').onclick = async () => {
    if (shotsBusy || !shots.length) return;
    shotsBusy = true;
    try {
      const files = await inatPack(), I = inatState();
      $('shotsMsg').textContent = 'Pick iNaturalist in the share menu.';
      await navigator.share({ files, title: I.species.trim() || 'Jumping spider' });
    } catch (e) { if (e.name !== 'AbortError') { console.error(e); $('shotsMsg').textContent = 'Couldn\'t share: ' + e.message + '. Use Save photos instead.'; } }
    finally { shotsBusy = false; }
  };
  $('btnShotsClose').onclick = () => { if (!shotsBusy) $('shotsSheet').classList.remove('open'); };
  $('btnBoard').onclick = () => { if (!shotsBusy) showLeaderboard(); };
  updateBoardBtn();
  $('shotsSheet').addEventListener('click', e => { if (e.target === $('shotsSheet') && !shotsBusy) $('shotsSheet').classList.remove('open'); });
  $('btnThisFrame').onclick = async () => {
    const [w, h] = outputDims(4320);
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const R = new Renderer(c); R.setSize(w, h);
    const m = currentM();
    R.upload(video, state.previewInfo, Math.hypot(m[0], m[1]) * state.previewInfo.dispH / h > 1.25, state.compare ? null : debandAt(currentIndex(), state.previewInfo));
    R.render(m, lookAtTime(state.mediaTime), { pxScale: 1, raw: state.compare, black: !state.compare && state.stab.on && darkMode() });
    const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/png' }) : await new Promise(r => c.toBlob(r, 'image/png'));
    R.dispose();
    const shot = { i: currentIndex(), t: state.mediaTime, blob, name: `MacroCut_${stem()}_${fmt(state.mediaTime).replace(/[:.]/g, '-')}.png` };
    download(blob, shot.name);
    toast(`Saved ${w}×${h} still`, 1800);
    shots.unshift(shot); await renderShotCard(shot, true); $('btnShotsSaveAll').style.display = ''; renderInat();   // also here, to pick for iNaturalist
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
              R.upload(f, info, Math.hypot(m[0], m[1]) * info.dispH / h > 1.25, debandAt(i, info)); R.render(m, lookAtTime(T[i]), { pxScale: 1, black: state.stab.on && darkMode() }); got = true;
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
      renderInat();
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
