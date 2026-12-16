// MacroCut: Steady a batch. Pick several clips and each one is opened, steadied and exported in turn with the same
// settings, exactly as if done by hand (same measurement, same export), then saved. Made for a handful of short clips.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { cloneLook, defaultLook, PRESETS } from '../look.js';
import { $, DEST, LEVELS, RES, persist, state, toast } from './base.js';
import { keepAwake, loadFile, pause } from './clip.js';
import { setStabOn, syncControls } from './controls.js';
import { batchExport, finishedAlert, prepareAlerts, stopExport } from './export.js';
import { ensureAnalysis } from './stills.js';
import { holdPage } from './guard.js';

const LOOKS = [['natural', 'Natural'], ['pop', 'Spood pop'], ['off', 'Off'], ['this', 'Like the clip on screen']];
const B = { files: [], rows: [], level: 'medium', look: 'natural', res: 'source', audio: true, running: false, stopped: false, thisLook: null };
const mb = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`;
const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function lookFor(choice) {
  if (choice === 'this' && B.thisLook) return cloneLook(B.thisLook);
  if (choice === 'off') return { ...defaultLook(), off: true };
  return { ...defaultLook(), preset: PRESETS[choice] ? choice : 'natural' };
}

function pillRow(id, items, value, set) {
  const g = $(id); g.innerHTML = '';
  for (const [k, label] of items) {
    const b = document.createElement('button'); b.className = 'pill-btn' + (k === value ? ' active' : ''); b.textContent = label;
    b.disabled = B.running; b.onclick = () => { set(k); render(); };
    g.appendChild(b);
  }
}

function render() {
  const n = B.files.length, done = B.rows.filter(r => r.state === 'done');
  $('batchTitle').textContent = B.running ? `Steadying ${n} clips…` : done.length && !B.running && B.rows.every(r => r.state !== 'waiting') ? `Done: ${done.length} of ${n} saved` : `Steady ${n} clips`;
  pillRow('batchLevel', Object.entries(LEVELS).map(([k, v]) => [k, v.label]), B.level, k => { B.level = k; });
  $('batchLevelDesc').textContent = LEVELS[B.level].desc;
  pillRow('batchLook', LOOKS.filter(([k]) => k !== 'this' || B.thisLook), B.look, k => { B.look = k; });
  pillRow('batchRes', ['source', '1440', '1080', '720'].map(k => [k, k === 'source' ? 'Full size' : DEST[k].name(RES[k])]), B.res, k => { B.res = k; });
  $('batchResHint').textContent = B.res === 'source' ? 'Each clip at its own size (4K stays 4K).' : DEST[B.res].hint;
  $('batchAudio').checked = B.audio; $('batchAudio').disabled = B.running;
  $('batchOptions').style.display = B.running || done.length ? 'none' : 'flex';
  $('batchList').innerHTML = B.rows.map((r, i) => {
    const pct = r.state === 'rendering' ? Math.round(r.p * 100) : r.state === 'done' ? 100 : 0;
    const msg = r.state === 'waiting' ? (B.running ? 'Waiting' : mb(r.file.size))
      : r.state === 'opening' ? 'Opening…'
      : r.state === 'measuring' ? 'Measuring the shake…'
      : r.state === 'rendering' ? `Rendering… ${pct}%`
      : r.state === 'done' ? `✓ Saved as ${esc(r.name)} (${mb(r.blob.size)}, ${Math.round(r.secs)} s)`
      : r.state === 'failed' ? `✗ ${esc(r.error)}`
      : 'Not done (stopped)';
    return `<div class="batch-row ${r.state}"><div class="batch-name">${i + 1}. ${esc(r.file.name)}</div><div class="batch-msg">${msg}</div>`
      + (r.state === 'rendering' || r.state === 'measuring' || r.state === 'opening' ? `<div class="bar"><div style="width:${r.state === 'rendering' ? pct : 4}%"></div></div>` : '')
      + (r.state === 'done' ? `<button class="pill-btn batch-save" data-i="${i}">Save again</button>` : '') + '</div>';
  }).join('');
  $('batchList').querySelectorAll('.batch-save').forEach(b => b.onclick = () => { const r = B.rows[+b.dataset.i]; saveBlob(r.blob, r.name); });
  $('btnBatchGo').style.display = B.running || done.length ? 'none' : '';
  $('btnBatchClose').textContent = B.running ? 'Stop' : 'Close';
  $('btnBatchShare').style.display = !B.running && done.length && navigator.canShare ? '' : 'none';
  $('batchNote').style.display = B.running ? '' : 'none';
}

function saveBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function openBatch(files) {
  if (B.running) return toast('A batch is already running', 2000);
  B.files = [...files]; B.rows = B.files.map(file => ({ file, state: 'waiting', p: 0 }));
  B.thisLook = state.clip ? cloneLook(state.look) : null;
  B.look = B.thisLook ? 'this' : 'natural';
  B.level = LEVELS[state.stab.level] ? state.stab.level : 'medium';
  B.res = RES[state.exp.res] ? state.exp.res : 'source';
  B.audio = state.exp.audio !== false;
  render(); $('batchSheet').classList.add('open');
}

async function runBatch() {
  // leaving the page mid-batch loses the clip being made: Back stays in MacroCut until the batch ends
  const release = holdPage('Your clips are still being steadied, so Back is switched off until they\'re done. To stop, tap Stop.');
  try { await batchLoop(); } finally { release(); }
}
async function batchLoop() {
  B.running = true; B.stopped = false; pause(); prepareAlerts();
  const keep = { focus: state.exp.focus, clean: state.exp.clean, audio: state.exp.audio };
  state.exp.focus = 'off'; state.exp.clean = false; state.exp.audio = B.audio;   // plain steadied exports: no focus build-up or extra clean
  const awake = await keepAwake();
  render();
  for (const r of B.rows) {
    if (B.stopped) { r.state = 'skipped'; continue; }
    const fail = msg => { r.state = 'failed'; r.error = msg; render(); };
    r.state = 'opening'; render();
    await loadFile(r.file);
    if (!state.clip || state.clip.file !== r.file) { fail('Couldn\'t open this clip'); continue; }
    if (B.stopped) { r.state = 'skipped'; continue; }
    // the whole clip (or the part you kept before, if you edited this clip already) gets one look and the steadiness
    state.look = lookFor(B.look);
    for (const sg of state.segments) delete sg.look;
    state.stab.level = B.level; state.stab.maxCrop = LEVELS[B.level].maxCrop;
    syncControls(); persist();
    r.state = 'measuring'; render();
    setStabOn(true);
    const measured = await ensureAnalysis('Measuring the shake…');
    if (B.stopped) { r.state = 'skipped'; continue; }
    if (!measured || !state.stab.on) { fail('Couldn\'t measure the shake in this clip'); continue; }
    r.used = { level: state.stab.level, preset: state.look.preset, off: !!state.look.off, measured: !!state.analysis, zoomIn: state.plan ? state.plan.cropPct : null };
    r.state = 'rendering'; r.p = 0; render();
    let shown = 0;
    const res = await batchExport(B.res, { onProgress: p => { r.p = p; if (p - shown >= 0.05 || p >= 1) { shown = p; render(); } } });
    if (!res) { r.state = 'skipped'; B.stopped = true; continue; }
    if (!res.ok) { fail(`Export failed: ${res.error}`); continue; }
    Object.assign(r, { state: 'done', name: res.name, blob: res.blob, secs: res.secs }); render();
  }
  Object.assign(state.exp, keep); persist();
  awake(); B.running = false;
  const done = B.rows.filter(x => x.state === 'done').length, n = B.rows.length;
  finishedAlert(done > 0, done === n ? `All ${n} steadied videos are saved to Downloads.` : `${done} of ${n} videos saved.`);
  render();
}

export function initBatch() {
  // one clip opens it for editing; several start a batch
  $('fileInput').onchange = e => {
    const fs = [...(e.target.files || [])];
    if (fs.length > 1) openBatch(fs); else if (fs[0]) loadFile(fs[0]);
  };
  $('btnBatchPick').onclick = () => { $('fileInput').value = ''; $('fileInput').click(); };
  $('btnBatchGo').onclick = () => { if (!B.running && B.rows.length) runBatch(); };
  $('batchAudio').onchange = e => { B.audio = e.target.checked; };
  $('btnBatchClose').onclick = () => {
    if (B.running) {
      B.stopped = true;
      if (state.analysing) state.analysing.abort();
      stopExport();
      toast('Stopping after this step…', 2000);
      return;
    }
    $('batchSheet').classList.remove('open');
  };
  $('btnBatchShare').onclick = async () => {
    const files = B.rows.filter(r => r.state === 'done').map(r => new File([r.blob], r.name, { type: 'video/mp4' }));
    try {
      if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files, title: `${files.length} steadied clips` });
      else toast('Sharing several videos isn\'t supported here: they\'re in Downloads', 3000);
    } catch (e) { if (e.name !== 'AbortError') toast('Share failed: ' + e.message, 2500); }
  };
  $('batchSheet').addEventListener('click', e => { if (e.target === $('batchSheet') && !B.running) $('batchSheet').classList.remove('open'); });
  window.__macrocutBatch = { open: openBatch, state: B };   // tests
}
