// MacroCut: carrying out a queue of clips. Each clip is opened, given its own settings (js/clipcfg.js) and exported in
// turn, exactly as if done by hand (same measurement, same export), then saved. The clips and settings are picked in
// js/app/clips.js. Made to be left alone: a clip that fails is tried once more, then skipped; the queue is remembered, so
// if the phone closes MacroCut the rest can be carried on.
// Part of the app; js/app.js runs every part's init() in order.
import { cloneLook } from '../look.js';
import { about, cfgWords, sliderOf } from '../clipcfg.js';
import { $, DEST, EVEN_OFF, LEVELS, RES, evenUsable, invalidate, persist, state, toast } from './base.js';
import { keepAwake, loadFile, pause } from './clip.js';
import { analyse, setStabOn, syncControls } from './controls.js';
import { batchExport, finishedAlert, prepareAlerts, stopExport } from './export.js';
import { flushSave } from './history.js';
import { runAutoLight } from './lighttools.js';
import { setAdj } from './lookpanel.js';
import { download, ensureAnalysis } from './stills.js';
import { holdPage } from './guard.js';
import { batchRoom, clipKey, copyWhole, dropBatchCopies, loadProject } from '../store.js';

// rows: the clips being made; each is one of the grid's items: { name, cfg, handle | file, src, state, p, … }
const B = { rows: [], res: 'source', audio: true, toFolder: true, dir: null, outDir: null, running: false, stopped: false, securing: null, cancelSecure: false, onStart: () => {}, onDone: () => {}, onFinish: () => {} };
const LOST = 'Android took back MacroCut\'s access to this clip. Choose the folder or clip again.';
// the batch copy the editor has open (kept: it's in use), if any
const openCopy = () => (state.clip && state.clip.file && state.clip.file.privateCopy) || null;
const keepOpen = () => [openCopy()].filter(Boolean);
const mb = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`;
const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isLost = e => !!e && (/NotReadable|NotFound|NotAllowed/.test(e.name || '') || /could not be read|could not be found/i.test(e.message || ''));

// A clip from a folder is asked for afresh each time: that never lapses while Chrome may read the folder.
async function fileOf(it) {
  if (it.src) return it.src;
  return it.handle ? it.handle.getFile() : it.file;
}
const finished = () => B.rows.length > 0 && !B.running && B.rows.every(r => r.state !== 'waiting');

function timeLeft() {
  const did = B.rows.filter(r => r.state === 'done' && r.dur && r.took), left = B.rows.filter(r => !['done', 'failed', 'skipped'].includes(r.state));
  if (!did.length || !left.length || left.some(r => !r.dur)) return '';
  const rate = did.reduce((x, r) => x + r.took, 0) / did.reduce((x, r) => x + r.dur, 0);
  return `${about(left.reduce((x, r) => x + r.dur * (r.state === 'rendering' ? 1 - r.p : 1), 0) * rate)} left`;
}
function message(r) {
  switch (r.state) {
    case 'waiting': return r.note || cfgWords(r.cfg).join(' · ');
    case 'opening': return 'Opening…';
    case 'measuring': return 'Measuring the clip…';
    case 'light': return 'Setting the light…';
    case 'rendering': return `Making the video… ${Math.round(r.p * 100)}%`;
    case 'done': return `✓ ${r.savedIn === 'folder' ? 'Saved in the MacroCut folder' : 'Saved to Downloads'} (${mb(r.size)})${r.note ? `. ${r.note}` : ''}`;
    case 'failed': return `✗ ${r.error}`;
    default: return 'Not done (stopped)';
  }
}
function render() {
  const n = B.rows.length, done = B.rows.filter(r => r.state === 'done').length, fin = finished();
  const at = Math.min(n, B.rows.filter(r => ['done', 'failed', 'skipped'].includes(r.state)).length + 1), left = timeLeft();
  $('batchTitle').textContent = B.running ? `Making clip ${at} of ${n}${left ? ` · ${left}` : ''}` : fin ? `Done: ${done} of ${n} saved` : `Make ${n} clip${n === 1 ? '' : 's'}`;
  const g = $('batchRes'); g.innerHTML = '';
  for (const k of ['source', '1440', '1080', '720']) {
    const b = document.createElement('button'); b.className = 'pill-btn' + (k === B.res ? ' active' : '');
    b.textContent = k === 'source' ? 'Full size' : DEST[k].name(RES[k]); b.onclick = () => { B.res = k; render(); before(); }; g.appendChild(b);
  }
  $('batchResHint').textContent = B.res === 'source' ? 'Each clip at its own size (4K stays 4K).' : DEST[B.res].hint;
  $('batchAudio').checked = B.audio; $('batchFolder').checked = B.toFolder; $('batchFolderRow').style.display = B.dir ? '' : 'none';
  $('batchOptions').style.display = B.running || fin ? 'none' : 'flex';
  $('batchList').innerHTML = B.rows.map((r, i) => {
    const pct = r.state === 'rendering' ? Math.round(r.p * 100) : 4, busy = ['opening', 'measuring', 'light', 'rendering'].includes(r.state);
    return `<div class="batch-row ${r.state}"><div class="batch-name">${i + 1}. ${esc(r.name)}</div><div class="batch-msg">${esc(message(r))}</div>`
      + (busy ? `<div class="bar"><div style="width:${pct}%"></div></div>` : '')
      + (r.state === 'done' && r.blob ? `<button class="pill-btn batch-save" data-i="${i}">Save again</button>` : '') + '</div>';
  }).join('');
  $('batchList').querySelectorAll('.batch-save').forEach(b => b.onclick = () => { const r = B.rows[+b.dataset.i]; download(r.blob, r.outName); });
  $('btnBatchGo').style.display = B.running || fin ? 'none' : '';
  $('btnBatchGo').disabled = !!B.securing || !B.rows.some(r => r.state === 'waiting');
  $('btnBatchGo').textContent = B.securing ? 'Getting clips ready…' : 'Start';
  $('btnBatchClose').textContent = B.running ? (B.stopped ? 'Stopping…' : 'Stop') : fin ? 'Close' : 'Back';
  $('btnBatchShare').style.display = fin && B.rows.some(r => r.blob) && navigator.canShare ? '' : 'none';
  $('batchNote').style.display = B.running ? '' : 'none';
  if (rest.on) restText();
}
// What to know before walking away: how much there is to make, room, charge, and Chrome's question about downloads
async function before() {
  const secs = B.rows.reduce((x, r) => x + (r.dur || 0), 0), all = B.rows.every(r => r.dur && r.w), said = [];
  if (all) {
    const bits = B.rows.reduce((x, r) => {
      const k = Math.min(1, RES[B.res] / Math.min(r.w, r.h));
      return x + r.dur * Math.min((DEST[B.res] || {}).maxBitrate || 80e6, Math.max(6e6, r.w * r.h * k * k * 60 * 0.22));
    }, 0);
    said.push(`${about(secs).replace('about a minute', 'Under two minutes').replace(/^a/, 'A')} of video. Needs up to ${mb(bits / 8 * 1.1)} of free space.`);
  }
  if (!(B.dir && B.toFolder)) said.push('These save to Downloads. Chrome may ask to allow several downloads when the second one finishes, so stay until then the first time.');
  try { const b = await navigator.getBattery(); if (!b.charging) said.push(`The phone isn't charging (${Math.round(b.level * 100)}%).`); } catch (e) { /* not supported */ }
  $('batchBefore').textContent = said.join(' ');
}

function openBatch(items, dir) {
  if (B.running) return toast('Clips are already being made', 2000);
  B.rows = items; B.dir = dir || null; B.outDir = null;
  for (const r of items) Object.assign(r, { state: r.secureError ? 'failed' : 'waiting', error: r.secureError, p: 0, note: null, blob: null });
  B.res = RES[state.exp.res] ? state.exp.res : 'source';
  B.audio = state.exp.audio !== false;
  render(); before(); $('batchSheet').classList.add('open');
}

// Clips picked one by one: copy each into MacroCut now, while Android still lets us read it (see copyWhole in store.js).
// Clips that don't fit in the space left are read from where they are (they may then fail later).
function secure(items, onChange) {
  const token = {}; B.secureToken = token; B.cancelSecure = false;
  const stop = () => B.cancelSecure || B.secureToken !== token;   // closed, or other clips picked meanwhile
  const job = (async () => {
    await dropBatchCopies(keepOpen());   // leftovers of an earlier batch
    let room = await batchRoom();
    for (const [i, r] of items.entries()) {
      if (stop()) return;
      if (r.file.size * 1.05 + 200e6 > room) { r.direct = true; continue; }
      let shown = -5;
      try {
        const f = await copyWhole(r.file, `${Date.now()}_${i}`, p => { if (p - shown >= 5) { shown = p; onChange(i, p); } }, stop);
        if (f) { r.src = f; room -= f.size; }
      } catch (e) {
        if (stop()) return;
        console.error(e); r.secureError = isLost(e) ? LOST : `Couldn't copy this clip: ${e.message || e}`;
        if (B.rows.includes(r) && !B.running) Object.assign(r, { state: 'failed', error: r.secureError });
      }
    }
  })().finally(() => { if (B.secureToken === token) { B.securing = null; onChange(null); render(); } });
  B.securing = job;
  return job;
}
function dropSecured() { B.cancelSecure = true; if (!B.running) dropBatchCopies(keepOpen()); }

// ── a black screen while it works: less heat, no burn-in, and nothing gets tapped by accident ──
const rest = { on: false, timer: null, n: 0 };
function restText() {
  $('restText').innerHTML = `${esc($('batchTitle').textContent)}<br>Tap to wake`;
  $('restText').style.top = `${12 + (rest.n++ * 17) % 70}%`;
}
function restSoon() {
  clearTimeout(rest.timer); if (rest.on) { rest.on = false; $('restScreen').style.display = 'none'; }
  if (B.running) rest.timer = setTimeout(() => { if (!B.running) return; rest.on = true; restText(); $('restScreen').style.display = ''; }, 45000);
}

async function runBatch() {
  // asked for now, while there's someone to answer: may MacroCut write into the folder?
  if (B.dir && B.toFolder) {
    try {
      if (await B.dir.requestPermission({ mode: 'readwrite' }) === 'granted') B.outDir = await B.dir.getDirectoryHandle('MacroCut', { create: true });
      else { B.toFolder = false; render(); before(); return toast('Not allowed, so these will save to Downloads instead. Tap Start again to go ahead.', 5000); }
    } catch (e) { console.warn(e); B.toFolder = false; render(); before(); return toast('Chrome can\'t write into that folder, so these will save to Downloads instead. Tap Start again to go ahead.', 5000); }
  }
  // leaving the page mid-batch loses the clip being made: Back stays in MacroCut until the batch ends
  const release = holdPage('Your clips are still being made, so Back is switched off until they\'re done. To stop, tap Stop.');
  try { await batchLoop(); } finally { release(); B.running = false; document.body.classList.remove('clips-running'); restSoon(); render(); B.onFinish(); }
}
// Into the folder, checked by reading its size back; otherwise to Downloads. Resolves where it went.
async function saveOut(blob, name) {
  if (B.outDir) {
    try {
      const h = await B.outDir.getFileHandle(name, { create: true });
      await blob.stream().pipeTo(await h.createWritable());
      const f = await h.getFile(); if (f.size === blob.size) return 'folder';
      throw new Error(`wrote ${f.size} of ${blob.size} bytes`);
    } catch (e) { console.warn('could not save into the folder', e); B.outDir.removeEntry(name).catch(() => {}); }
  }
  download(blob, name); return 'downloads';
}

// Give the open clip its settings, measuring it first where they need that. Returns an error, or null.
async function applyCfg(r, before) {
  const c = r.cfg, busy = s => { r.state = s; render(); };
  const measure = async ev => {
    if (state.analysis && (!ev || state.analysis.ev)) return true;
    busy('measuring');
    if (!state.analysis) await ensureAnalysis('Measuring the clip…'); else await analyse();
    return !!state.analysis;
  };
  if (c.asIs && before) {
    const ev = !!(before.even && before.even.on) || (before.segments || []).some(s => s.even && s.even.on), on = !!(before.stab && before.stab.on);
    if ((on || ev) && !await measure(ev)) return 'Couldn\'t measure the shake in this clip';
    state.stab.on = on;
  } else {
    // the whole clip (or the part you kept before, if you edited this clip already) gets one look and the steadiness
    state.look = cloneLook(c.look); state.even = { ...EVEN_OFF, on: c.even };
    for (const sg of state.segments) { delete sg.look; delete sg.even; }
    const on = c.level !== 'off'; if (on) { state.stab.level = c.level; state.stab.maxCrop = LEVELS[c.level].maxCrop; }
    state.stab.on = false;
    if ((on || c.even) && !await measure(c.even)) return B.stopped ? null : 'Couldn\'t measure the shake in this clip';
    if (B.stopped) return null;
    setStabOn(on);
    if (c.even && !evenUsable()) { state.even = { ...EVEN_OFF }; r.note = 'Brightness left as filmed (black background)'; }
    invalidate();
    if (c.auto) {
      busy('light');
      if (await runAutoLight()) { const e = sliderOf(c, 'exposure') / 100; if (e) setAdj(state.look, 'exposure', Math.max(-1, Math.min(1, (state.look.adj.exposure || 0) + e))); }
      else r.note = 'Too dark to judge the light';
    }
  }
  syncControls(); invalidate(); persist();
  r.used = { level: state.stab.on ? state.stab.level : 'off', look: cloneLook(state.look), even: state.even.on, measured: !!state.analysis, speed: state.speed, parts: state.segments.length };
  return null;
}
// One clip, start to finish: true when saved, false when it failed (r.error says why), null when stopped
async function makeOne(r) {
  const fail = msg => { r.error = msg; return false; };
  r.state = 'opening'; r.p = 0; r.note = null; render();
  let file, edit = null;
  try { file = await fileOf(r); } catch (e) { return fail(isLost(e) ? LOST : `Couldn't read this clip: ${e.message || e}`); }
  const key = r.key = clipKey(file);
  await flushSave();
  try { edit = await loadProject(key); } catch (e) { /* no saved edit */ }
  state.speed = 1;   // (a clip opened before this one may have been slowed)
  const opened = await loadFile(file);
  dropBatchCopies(B.rows.filter(x => x.state === 'waiting' || x === r).map(x => x.src && x.src.privateCopy).concat(openCopy()).filter(Boolean));   // done with the clip before
  if (!opened || !opened.ok) return fail(opened && opened.lost ? LOST : `Couldn't open this clip: ${(opened && opened.error) || 'unknown error'}`);
  if (B.stopped) return null;
  const err = await applyCfg(r, edit);
  if (B.stopped) return null;
  if (err) return fail(err);
  r.state = 'rendering'; render();
  let shown = 0;
  const res = await batchExport(B.res, { save: saveOut, onProgress: p => { r.p = p; if (p - shown >= 0.05 || p >= 1) { shown = p; render(); } } });
  if (!res) return null;
  if (!res.ok) return fail(`Export failed: ${res.error}`);
  // a video in the folder is safely on the phone; one sent to Downloads is kept until this is closed, in case it didn't arrive
  Object.assign(r, { outName: res.name, size: res.blob.size, savedIn: res.savedIn, blob: res.savedIn === 'folder' ? null : res.blob });
  await flushSave();
  return true;
}
async function batchLoop() {
  B.running = true; B.stopped = false; B.onStart(); document.body.classList.add('clips-running'); pause(); prepareAlerts(); restSoon();
  const keep = { focus: state.exp.focus, clean: state.exp.clean, audio: state.exp.audio }, scope = state.scope;
  state.exp.focus = 'off'; state.exp.clean = false; state.exp.audio = B.audio;   // plain exports: no focus build-up or extra clean
  state.scope = 'all';
  const awake = await keepAwake();
  render();
  try {
    for (const r of B.rows) {
      if (r.state !== 'waiting') continue;   // couldn't be copied: already says why
      if (B.stopped) { r.state = 'skipped'; continue; }
      const t0 = performance.now(); let ok = false;
      for (let go = 0; go < 2 && !ok; go++) {
        if (go) {   // the phone may have taken the video hardware back (a call, another app): once more, when MacroCut is on screen
          await sleep(1500); while (document.visibilityState === 'hidden' && !B.stopped) await sleep(500);
          if (B.stopped) { ok = null; break; }
        }
        try { ok = await makeOne(r); } catch (e) { console.error(e); r.error = `Something went wrong: ${e.message || e}`; ok = false; }
        if (ok === null) break;
      }
      if (ok === null) { r.state = 'skipped'; B.stopped = true; continue; }
      r.state = ok ? 'done' : 'failed'; r.took = (performance.now() - t0) / 1000; render();
      if (ok) await B.onDone(r);
    }
  } finally { Object.assign(state.exp, keep); state.scope = scope; syncControls(); persist(); awake(); }
  dropBatchCopies(keepOpen());   // keep only the clip left open in the editor
  B.running = false;
  const done = B.rows.filter(x => x.state === 'done').length, n = B.rows.length;
  finishedAlert(done > 0, done === n ? `All ${n} videos are saved.` : `${done} of ${n} videos saved.`);
}

export function initBatch() {
  dropBatchCopies();   // copies left by a batch that didn't finish (page closed): nothing is open yet
  $('btnBatchGo').onclick = () => { if (!B.running && !B.securing && B.rows.length) runBatch(); };
  $('batchAudio').onchange = e => { B.audio = e.target.checked; };
  $('batchFolder').onchange = e => { B.toFolder = e.target.checked; before(); };
  $('btnBatchClose').onclick = () => {
    if (B.running) {
      B.stopped = true;
      if (state.analysing) state.analysing.abort();
      stopExport(); render();
      return;
    }
    for (const r of B.rows) r.blob = null;
    $('batchSheet').classList.remove('open');
  };
  $('btnBatchShare').onclick = async () => {
    const files = B.rows.filter(r => r.blob).map(r => new File([r.blob], r.outName, { type: 'video/mp4' }));
    try {
      if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files, title: `${files.length} clips` });
      else toast('Sharing several videos isn\'t supported here: they\'re in Downloads', 3000);
    } catch (e) { if (e.name !== 'AbortError') toast('Share failed: ' + e.message, 2500); }
  };
  $('batchSheet').addEventListener('click', e => { if (e.target === $('batchSheet') && !B.running) $('btnBatchClose').click(); });
  window.addEventListener('pointerdown', () => { if (B.running) restSoon(); }, true);
  $('restScreen').addEventListener('click', e => e.stopPropagation());
}

export { B, dropSecured, fileOf, keepOpen, openBatch, secure };
