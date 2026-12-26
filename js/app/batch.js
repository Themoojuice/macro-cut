// MacroCut: carrying out a queue of clips. Each clip is opened, given its own settings (js/clipcfg.js) and exported in
// turn, exactly as if done by hand (same measurement, same export), then saved. The clips and settings are picked in
// js/app/clips.js. Made to be left alone: a clip that fails is tried once more, then skipped; the queue is remembered, so
// if the phone closes MacroCut the rest can be carried on.
// Part of the app; js/app.js runs every part's init() in order.
import { AUTO_KEYS } from '../light.js';
import { adjFor, baseOf, cloneLook, LIMITS, resolveLook } from '../look.js';
import { Renderer } from '../gpu.js';
import { matchShift, shiftToWB, subjectPoints } from '../match.js';
import { joinMP4 } from '../mp4join.js';
import { about, cfgWords, clock, sliderOf } from '../clipcfg.js';
import { $, LOST_ACCESS, DEST, EVEN_OFF, SPOT_OFF, LEVELS, RES, evenUsable, hideToast, invalidate, outAspect, outputDims, persist, state, toast } from './base.js';
import { keepAwake, loadFile, pause } from './clip.js';
import { analyse, setStabOn, syncControls } from './controls.js';
import { batchExport, exportFps, finishedAlert, keepLast, prepareAlerts, stopExport } from './export.js';
import { flushSave } from './history.js';
import { readFrames, runAutoLight } from './lighttools.js';
import { setAdj } from './lookpanel.js';
import { lightSpider, stopLight } from './spider.js';
import { download, ensureAnalysis } from './stills.js';
import { holdPage } from './guard.js';
import { batchRoom, clipKey, copyWhole, dropBatchCopies, loadProject } from '../store.js';

// rows: the clips being made; each is one of the grid's items: { name, cfg, handle | file, src, state, p, … }
// join: make one video of them all, in the order of rows; match: bring every clip to the light and colour of B.ref;
// crop: a clip of another shape fills the frame (else it's shown whole, black either side)
const B = { join: false, match: true, crop: false, ref: null, joined: null, phase: '', rows: [], res: 'source', audio: true, toFolder: true, dir: null, outDir: null, running: false, stopped: false, securing: null, cancelSecure: false, onStart: () => {}, onDone: () => {}, onFinish: () => {} };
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
const finished = () => B.rows.length > 0 && !B.running && B.ran && B.rows.every(r => r.state !== 'waiting');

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
    case 'spider': return r.at && r.at[0] === 'look' ? `Finding the spider… ${Math.round(100 * r.at[1])}%` : r.at && r.at[0] === 'measure' ? 'Measuring the clip…' : 'Lighting the spider…';
    case 'looking': return 'Looking at the spider…';
    case 'looked': return `Ready${r.note ? `. ${r.note}` : ''}`;
    case 'made': return `✓ Made${r.note ? `. ${r.note}` : ''}`;
    case 'rendering': return `Making the video… ${Math.round(r.p * 100)}%`;
    case 'done': return `✓ ${r.savedIn === 'folder' ? 'Saved in the MacroCut folder' : 'Saved to Downloads'} (${mb(r.size)})${r.note ? `. ${r.note}` : ''}`;
    case 'failed': return `✗ ${r.error}`;
    default: return 'Not done (stopped)';
  }
}
function render() {
  const n = B.rows.length, done = B.rows.filter(r => r.state === 'done').length, fin = finished();
  const single = !B.join || n < 2;
  const at = Math.min(n, B.rows.filter(r => ['done', 'failed', 'skipped', 'made', B.phase === 'Looking at' ? 'looked' : ''].includes(r.state)).length + 1), left = timeLeft();
  $('batchTitle').textContent = B.running ? (B.phase === 'Joining' ? 'Joining them up…' : `${B.phase} clip ${at} of ${n}${left ? ` · ${left}` : ''}`) : fin ? (B.joined ? `Done: ${B.joined.clips} clips in one video` : `Done: ${done} of ${n} saved`) : !single ? `Join ${n} clips` : `Make ${n} clip${n === 1 ? '' : 's'}`;
  const g = $('batchRes'); g.innerHTML = '';
  for (const k of ['source', '1440', '1080', '720']) {
    const b = document.createElement('button'); b.className = 'pill-btn' + (k === B.res ? ' active' : '');
    b.textContent = k === 'source' ? 'Full size' : DEST[k].name(RES[k]); b.onclick = () => { B.res = k; render(); before(); }; g.appendChild(b);
  }
  $('batchResHint').textContent = B.res === 'source' ? 'Each clip at its own size (4K stays 4K).' : DEST[B.res].hint;
  $('batchAudio').checked = B.audio; $('batchFolder').checked = B.toFolder; $('batchFolderRow').style.display = B.dir ? '' : 'none';
  $('batchOptions').style.display = B.running || fin ? 'none' : 'flex';
  $('batchJoinRow').style.display = n > 1 ? '' : 'none'; $('batchJoin').checked = B.join; $('batchJoinOpts').style.display = single ? 'none' : 'flex'; $('batchMatch').checked = B.match;
  $('batchShape').querySelectorAll('.pill-btn').forEach(b => b.classList.toggle('active', (b.dataset.crop === '1') === B.crop));
  const J = fin && B.joined, u = J && J.url; $('batchJoined').style.display = J ? 'flex' : 'none';
  if (J && !u) { J.url = URL.createObjectURL(J.blob); $('joinedVideo').src = J.url; }
  $('joinedInfo').textContent = J ? `✓ ${J.where === 'folder' ? 'Saved in the MacroCut folder' : 'Saved to Downloads'} as ${J.name} (${clock(J.secs)}, ${mb(J.size)}).${J.silent && J.silent < J.clips ? ` ${J.silent} clip${J.silent > 1 ? 's have' : ' has'} no sound.` : ''}` : '';
  $('batchSaid').textContent = fin ? B.note || '' : ''; $('batchSaid').style.display = fin && B.note ? '' : 'none';
  const sorting = !single && !B.running && !fin, ref = B.rows.includes(B.ref) ? B.ref : B.rows[0];
  $('batchList').innerHTML = B.rows.map((r, i) => {
    const pct = r.state === 'rendering' ? Math.round(r.p * 100) : 4, busy = ['opening', 'measuring', 'light', 'spider', 'rendering'].includes(r.state);
    return `<div class="batch-row ${r.state}">${sorting ? `<div class="batch-order">${r.pic ? `<img src="${r.pic.src}" alt="">` : ''}<button class="pill-btn" data-up="${i}" aria-label="Earlier"${i ? '' : ' disabled'}>↑</button><button class="pill-btn" data-down="${i}" aria-label="Later"${i < n - 1 ? '' : ' disabled'}>↓</button>${B.match ? `<button class="pill-btn${r === ref ? ' active' : ''}" data-ref="${i}">${r === ref ? '★ Match to this' : '☆ Match to this'}</button>` : ''}</div>` : ''}<div class="batch-name">${i + 1}. ${esc(r.name)}</div><div class="batch-msg">${esc(message(r))}</div>`
      + (busy ? `<div class="bar"><div style="width:${pct}%"></div></div>` : '')
      + (r.state === 'done' && r.blob ? `<button class="pill-btn batch-save" data-i="${i}">Save again</button>` : '') + '</div>';
  }).join('');
  $('batchList').querySelectorAll('.batch-save').forEach(b => b.onclick = () => { const r = B.rows[+b.dataset.i]; download(r.blob, r.outName); });
  const on = (k, f) => $('batchList').querySelectorAll(`[data-${k}]`).forEach(b => b.onclick = () => { f(+b.dataset[k]); render(); });
  on('up', i => { [B.rows[i - 1], B.rows[i]] = [B.rows[i], B.rows[i - 1]]; }); on('down', i => { [B.rows[i + 1], B.rows[i]] = [B.rows[i], B.rows[i + 1]]; }); on('ref', i => { B.ref = B.rows[i]; });
  $('btnBatchGo').style.display = B.running || fin ? 'none' : '';
  $('btnBatchGo').disabled = !!B.securing || !B.rows.some(r => r.state === 'waiting');
  $('btnBatchGo').textContent = B.securing ? 'Getting clips ready…' : 'Start';
  $('btnBatchClose').textContent = B.running ? (B.stopped ? 'Stopping…' : 'Stop') : fin ? 'Close' : 'Back';
  $('btnBatchShare').style.display = fin && (B.joined || B.rows.some(r => r.blob)) && navigator.canShare ? '' : 'none';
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
    said.push(`${about(secs).replace('about a minute', 'Under two minutes').replace(/^a/, 'A')} of video. Needs up to ${mb(bits / 8 * (B.join && B.rows.length > 1 ? 2.1 : 1.1))} of free space.`);
  }
  if (B.join && B.rows.length > 1) said.push('Each clip is made first, then joined without making it again, so nothing is lost and joining takes seconds.');
  else if (!(B.dir && B.toFolder)) said.push('These save to Downloads. Chrome may ask to allow several downloads when the second one finishes, so stay until then the first time.');
  try { const b = await navigator.getBattery(); if (!b.charging) said.push(`The phone isn't charging (${Math.round(b.level * 100)}%).`); } catch (e) { /* not supported */ }
  $('batchBefore').textContent = said.join(' ');
}

// Joined clips go in the order they were filmed, until moved; otherwise the order of the grid
function inOrder() { if (B.join) B.rows = B.rows.slice().sort((a, b) => (a.at || 0) - (b.at || 0)); }
function dropJoined() { if (B.joined && B.joined.url) { $('joinedVideo').removeAttribute('src'); $('joinedVideo').load(); URL.revokeObjectURL(B.joined.url); } B.joined = null; }
function openBatch(items, dir, was = null) {
  if (B.running) return toast('Clips are already being made', 2000);
  dropJoined(); B.ran = false; B.ref = null;
  B.rows = items; B.dir = dir || null; B.outDir = null; inOrder();
  for (const r of items) Object.assign(r, { state: r.secureError ? 'failed' : 'waiting', error: r.secureError, p: 0, note: null, blob: null });
  B.res = RES[state.exp.res] ? state.exp.res : 'source';
  B.audio = state.exp.audio !== false;
  if (was) {   // carrying on: joined the same way as before
    Object.assign(B, { join: was.on, match: was.match, crop: was.crop, res: was.res, ref: items.find(r => r.name === was.ref) || null });
    if (was.on) { const k = r => { const i = was.order.indexOf(r.name); return i < 0 ? 1e9 : i; }; B.rows = items.slice().sort((a, b) => k(a) - k(b)); }
  }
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
  try { await batchLoop(); } finally { release(); B.running = false; document.body.classList.remove('clips-running'); restSoon(); hideToast(); render(); B.onFinish(); }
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
    state.look = cloneLook(c.look); state.even = { ...EVEN_OFF, on: c.even }; state.spot = { ...SPOT_OFF, tr: state.spot.tr };   // (where the spider is, if that's known, still holds)
    for (const sg of state.segments) { delete sg.look; delete sg.even; }
    const on = c.level !== 'off'; if (on) { state.stab.level = c.level; state.stab.maxCrop = LEVELS[c.level].maxCrop; }
    state.stab.on = false;
    if ((on || c.even) && !await measure(c.even)) return B.stopped ? null : 'Couldn\'t measure the shake in this clip';
    if (B.stopped) return null;
    setStabOn(on);
    if (c.even && !evenUsable()) { state.even = { ...EVEN_OFF }; r.note = 'Brightness left as filmed (black background)'; }
    invalidate();
    const nudge = () => { const e = sliderOf(c, 'exposure') / 100; if (e) setAdj(state.look, 'exposure', Math.max(-1, Math.min(1, (state.look.adj.exposure || 0) + e))); };
    if (c.spider) {
      r.at = null; busy('spider'); const said = r.note, q = await lightSpider({ quiet: true, say: (what, p) => { const was = message(r); r.at = [what, p]; if (message(r) !== was) render(); } });
      if (B.stopped) return null;
      if (!q.ok) { if (q.error === LOST_ACCESS) return LOST; r.note = q.error || 'The light couldn\'t be judged'; }
      else {
        r.note = q.spider ? said : 'No spider found, so it\'s lit as a whole picture';
        if (r.auto) { for (const k of AUTO_KEYS) if (k in r.auto) setAdj(state.look, k, r.auto[k]); if (q.spider && r.auto.spot) Object.assign(state.spot, r.auto.spot); } else nudge();   // joined: the reference clip's
      }
    }
    if (c.auto) {
      busy('light');
      if (r.auto) { for (const k of AUTO_KEYS) if (k in r.auto) setAdj(state.look, k, r.auto[k]); }   // joined: the reference clip's
      else if (await runAutoLight()) nudge();
      else r.note = 'Too dark to judge the light';
    }
  }
  if (r.shift) { state.look = shifted(state.look, r.shift); for (const sg of state.segments) if (sg.look) sg.look = shifted(sg.look, r.shift); }
  syncControls(); invalidate(); persist();
  r.used = { level: state.stab.on ? state.stab.level : 'off', look: cloneLook(state.look), even: state.even.on, measured: !!state.analysis, speed: state.speed, parts: state.segments.length };
  return null;
}
// Open a clip and give it its settings: true, false when it failed (r.error says why), null when stopped
const fail = (r, msg) => { r.error = msg; return false; };
async function openOne(r) {
  r.state = 'opening'; r.p = 0; r.note = null; render();
  let file, edit = null;
  try { file = await fileOf(r); } catch (e) { return fail(r, isLost(e) ? LOST : `Couldn't read this clip: ${e.message || e}`); }
  const key = r.key = clipKey(file);
  await flushSave();
  if (r.edit !== undefined) edit = r.edit; else { try { edit = await loadProject(key); } catch (e) { /* no saved edit */ } }
  state.speed = 1;   // (a clip opened before this one may have been slowed)
  const opened = await loadFile(file);
  dropBatchCopies(B.rows.filter(x => x.state === 'waiting' || x === r || B.join).map(x => x.src && x.src.privateCopy).concat(openCopy()).filter(Boolean));   // done with the clip before
  if (!opened || !opened.ok) return fail(r, opened && opened.lost ? LOST : `Couldn't open this clip: ${(opened && opened.error) || 'unknown error'}`);
  if (B.stopped) return null;
  const err = await applyCfg(r, edit);
  if (B.stopped) return null;
  if (err) return fail(r, err);
  if (B.join) r.edit = edit;   // it's opened twice: the second time starts from the same edit
  return true;
}
// One clip, start to finish: true when saved, false when it failed, null when stopped
async function makeOne(r, part = false) {
  const ok = await openOne(r); if (!ok) return ok;
  if (part && r.said) r.note = r.said;
  r.state = 'rendering'; render();
  let shown = 0;
  const res = await batchExport(B.res, { save: part ? async () => 'part' : saveOut, part, onProgress: p => { r.p = p; if (p - shown >= 0.05 || p >= 1) { shown = p; render(); } } });
  if (!res) return null;
  if (!res.ok) return fail(r, `Export failed: ${res.error}`);
  // a video in the folder is safely on the phone; one sent to Downloads is kept until this is closed, in case it didn't arrive
  Object.assign(r, { outName: res.name, size: res.blob.size, savedIn: res.savedIn, blob: res.savedIn === 'folder' ? null : res.blob });
  await flushSave();
  return true;
}
// Do one step for a clip, once more if it fails (the phone may have taken the video hardware back: a call, another app)
async function twice(r, step) {
  let ok = false;
  for (let go = 0; go < 2 && !ok; go++) {
    if (go) { await sleep(1500); while (document.visibilityState === 'hidden' && !B.stopped) await sleep(500); if (B.stopped) return null; }
    try { ok = await step(r); } catch (e) { console.error(e); r.error = `Something went wrong: ${e.message || e}`; ok = false; }
    if (ok === null) return null;
  }
  return ok;
}

// ───────────── joining: every clip looked at first, matched to one of them, made to one size, then put end to end ─────────────
// A look with a change of light on top: { ev (stops), temp, wbTint }
function shifted(look, d) {
  const L = look.off ? { preset: null, off: false, adj: {} } : cloneLook(look), base = baseOf(L), now = resolveLook(L);
  for (const [k, v] of [['exposure', d.ev], ['temp', d.temp], ['wbTint', d.wbTint]]) { const [lo, hi] = LIMITS[k]; setAdj(L, k, adjFor(k, base[k], Math.max(lo, Math.min(hi, now[k] + v)))); }
  return L;
}
// Sample pictures (as filmed) with a look on them, → what's in focus as colours
let RJ = null;
// (spider: with its own light on it, and all of it counts, in focus or not. What else is in focus still does too: on the
// spider alone, one that has turned its darker side to the camera would leave the second clip's background too bright)
function lookedAt(frames, look, spider = null) {
  const { w, h } = frames[0]; if (!RJ || RJ.gl.isContextLost()) RJ = new Renderer(typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : document.createElement('canvas'));
  const gl = RJ.gl, info = { texW: w, texH: h, dispW: w, dispH: h, rot: 0, hdr: 0 }, L = { ...resolveLook(look), vignette: 0, glow: 0 }; RJ.setSize(w, h);
  return subjectPoints(frames.map(f => {
    RJ.upload(new ImageData(new Uint8ClampedArray(f.rgb), w, h), info, false); RJ.render([1, 0, 0, 0], spider && f.spot ? { ...L, spot: { mask: f.spot, w, h, lift: spider.lift, dim: spider.dim, top: spider.top } } : L, {});
    const px = new Uint8Array(w * h * 4), rgb = new Uint8Array(w * h * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    for (let y = 0; y < h; y++) rgb.set(px.subarray(4 * w * (h - 1 - y), 4 * w * (h - y)), 4 * w * y);   // (read back bottom row first)
    let subj = f.subj; if (spider && f.spot) { subj = f.subj.slice(); for (let i = 0; i < w * h; i++) subj[4 * i] = Math.max(subj[4 * i], f.spot[i]); }
    return { rgb, subj, w, h };
  }));
}
const inWords = d => {
  const out = []; if (Math.abs(d.ev) >= 0.05) out.push(`${Math.abs(d.ev).toFixed(1)} stops ${d.ev > 0 ? 'brighter' : 'darker'}`);
  if (Math.abs(d.temp) >= 0.04) out.push(d.temp > 0 ? 'warmer' : 'cooler'); if (Math.abs(d.wbTint) >= 0.04) out.push(d.wbTint > 0 ? 'less green' : 'less pink');
  return out.length ? `Matched: ${out.join(', ')}` : 'Already matches';
};
// How far each clip's light is from the reference's, measured on the pictures as they'd come out and checked by doing it again
async function matchAll(rows, ref) {
  const own = r => (r.cfg.asIs ? 0 : (resolveLook(r.cfg.look).exposure || 0)), sp = rows.every(r => r.lamp && r.frames.some(f => f.spot)), at = (r, L) => lookedAt(r.frames, L, sp ? r.lamp : null), goal = at(ref, ref.look);
  for (const r of rows) {
    if (r === ref) { r.said = 'The others match this one'; continue; }
    const d = { ev: 0, rg: 0, bg: 0 }; let fit = 0, got = !!goal;
    for (let it = 0; it < 4 && got; it++) {
      const wb = shiftToWB(d.rg, d.bg), s = matchShift(at(r, shifted(r.look, { ev: d.ev, ...wb })), goal); if (!s) { got = false; break; }
      d.ev = Math.max(-1.8, Math.min(1.8, d.ev + s.ev)); d.rg += s.rg; d.bg += s.bg; fit = s.fit; await sleep(0);
      if (Math.abs(s.ev) < 0.03 && Math.hypot(s.rg, s.bg) < 0.03) break;
    }
    if (!got) { r.said = 'Not matched: nothing sharp enough to compare'; continue; }
    // clips that share fewer colours (another side of the spider, another backdrop) get only part of the colour change
    const k = Math.max(0, Math.min(1, (fit - 0.5) / 0.4)), wb = shiftToWB(d.rg * k, d.bg * k);
    r.shift = { ev: d.ev, ...wb }; r.fit = fit; r.said = inWords(r.shift);
    r.shift.ev += own(r) - own(ref);   // the clip's own Exposure slider still counts, on top of the match
  }
}
async function joinLoop() {
  const rows = B.rows, ref0 = B.ref && rows.includes(B.ref) ? B.ref : rows[0], done = r => r.state !== 'failed';
  for (const r of rows) Object.assign(r, { shift: null, said: null, auto: null, frames: null, edit: undefined, blob: null });
  // 1. look at every clip, the reference first (its Auto light goes for all that have Auto light on)
  B.phase = 'Looking at';
  for (const r of [ref0, ...rows.filter(x => x !== ref0)]) {
    if (r.state !== 'waiting') continue;
    if (B.match && r !== ref0 && (r.cfg.auto || r.cfg.spider) && !r.cfg.asIs && ref0.lit) r.auto = ref0.lit;
    const ok = await twice(r, async x => {
      const o = await openOne(x); if (!o) return o;
      x.state = 'looking'; render();
      Object.assign(x, { look: cloneLook(state.look), aspect: outAspect(), dims: outputDims(RES[B.res]), rate: exportFps() });
      x.lamp = state.spot.on ? { lift: state.spot.lift, dim: state.spot.dim, top: state.spot.top } : null;
      if (x === ref0 && (x.cfg.auto || x.cfg.spider)) x.lit = { ...Object.fromEntries(AUTO_KEYS.map(k => [k, state.look.adj[k] || 0])), spot: x.lamp && { lift: x.lamp.lift, dim: x.lamp.dim } };
      if (B.match) { const f = await readFrames(rows.length > 10 ? 8 : 14, !!x.lamp); x.frames = f.length ? f : null; if (!f.length) return fail(x, 'Couldn\'t read this clip\'s pictures'); }
      return true;
    });
    if (ok === null) return stopped();
    r.state = ok ? 'looked' : 'failed'; render();
  }
  const good = rows.filter(done), ref = good.includes(ref0) ? ref0 : good[0]; if (good.length < 2) { for (const r of good) r.state = 'skipped'; B.note = 'Fewer than two clips could be used, so there was nothing to join.'; return; }
  if (B.match) { await matchAll(good, ref); render(); }
  // 2. one size and frame rate: the shape most of them have (the reference's, if it's a tie)
  const like = r => good.filter(x => Math.abs(x.aspect / r.aspect - 1) < 0.02).length, lead = good.slice().sort((a, b) => like(b) - like(a) || (b === ref) - (a === ref) || b.dims[0] * b.dims[1] - a.dims[0] * a.dims[1])[0];
  state.fit = { w: lead.dims[0], h: lead.dims[1], crop: B.crop }; const fps = state.exp.fps, hevc = state.exp.hevc; state.exp.fps = String(ref.rate); state.exp.hevc = false;
  B.phase = 'Making';
  await flushSave(); state.noSave = true;   // the match belongs to the joined video, not to each clip's own saved edit
  try {
    for (const r of good) {
      const ok = await twice(r, x => makeOne(x, true)); if (ok === null) return stopped();
      r.state = ok ? 'made' : 'failed'; r.frames = null; render();
    }
  } finally {
    state.fit = null; const f = state.clip && state.clip.file; if (f) await loadFile(f).catch(() => {});   // (the last one back as it was)
    state.noSave = false; state.exp.fps = fps; state.exp.hevc = hevc; invalidate(); }
  // 3. end to end
  const parts = good.filter(r => r.state === 'made' && r.blob); B.phase = 'Joining';
  if (!parts.length) return;
  const nameOf = () => `${parts[0].outName.replace(/(_\d{8}-\d{4})/, `_joined${parts.length}$1`)}`;
  let res = null;
  if (parts.length > 1) { try { res = await joinMP4(parts.map(r => r.blob)); } catch (e) { console.error(e); B.note = `Couldn't join them (${e.message || e}), so each clip was saved on its own.`; } }
  if (!res) { for (const r of parts) { r.savedIn = await saveOut(r.blob, r.outName); if (r.savedIn === 'folder') r.blob = null; r.state = 'done'; } return; }
  const name = nameOf(), where = await saveOut(res.blob, name); keepLast(res.blob, name);
  B.joined = { name, blob: res.blob, size: res.blob.size, secs: res.secs, where, starts: res.starts, clips: parts.length, silent: res.silent.length };
  for (const r of parts) { r.state = 'made'; r.blob = null; }
}
function stopped() { B.stopped = true; for (const r of B.rows) if (r.state !== 'failed') { r.state = 'skipped'; r.blob = r.frames = null; } }
async function queueLoop() {
  for (const r of B.rows) {
    if (r.state !== 'waiting') continue;   // couldn't be copied: already says why
    if (B.stopped) { r.state = 'skipped'; continue; }
    const t0 = performance.now(), ok = await twice(r, x => makeOne(x));
    if (ok === null) { r.state = 'skipped'; B.stopped = true; continue; }
    r.state = ok ? 'done' : 'failed'; r.took = (performance.now() - t0) / 1000; render();
    if (ok) await B.onDone(r);
  }
}
async function batchLoop() {
  B.running = true; B.ran = true; B.stopped = false; B.joined = null; B.note = ''; B.phase = 'Making'; for (const r of B.rows) Object.assign(r, { shift: null, auto: null, said: null, edit: undefined }); B.onStart(); document.body.classList.add('clips-running'); pause(); prepareAlerts(); restSoon();
  const keep = { focus: state.exp.focus, clean: state.exp.clean, audio: state.exp.audio }, scope = state.scope;
  state.exp.focus = 'off'; state.exp.clean = false; state.exp.audio = B.audio;   // plain exports: no focus build-up or extra clean
  state.scope = 'all';
  const awake = await keepAwake();
  render();
  try { if (B.join && B.rows.length > 1) await joinLoop(); else await queueLoop();
  } finally { Object.assign(state.exp, keep); state.scope = scope; syncControls(); persist(); awake(); }
  dropBatchCopies(keepOpen());   // keep only the clip left open in the editor
  B.running = false;
  if (B.joined) { for (const r of B.rows) if (r.state === 'made') await B.onDone(r); return finishedAlert(true, 'Your joined video is saved.'); }
  const done = B.rows.filter(x => x.state === 'done').length, n = B.rows.length;
  finishedAlert(done > 0, done === n ? `All ${n} videos are saved.` : `${done} of ${n} videos saved.`);
}

export function initBatch() {
  dropBatchCopies();   // copies left by a batch that didn't finish (page closed): nothing is open yet
  $('btnBatchGo').onclick = () => { if (!B.running && !B.securing && B.rows.length) runBatch(); };
  $('batchAudio').onchange = e => { B.audio = e.target.checked; };
  $('batchJoin').onchange = e => { B.join = e.target.checked; inOrder(); render(); before(); };
  $('batchMatch').onchange = e => { B.match = e.target.checked; render(); };
  $('batchShape').querySelectorAll('.pill-btn').forEach(b => b.onclick = () => { B.crop = b.dataset.crop === '1'; render(); });
  $('batchFolder').onchange = e => { B.toFolder = e.target.checked; before(); };
  $('btnBatchClose').onclick = () => {
    if (B.running) {
      B.stopped = true;
      if (state.analysing) state.analysing.abort();
      stopLight(); stopExport(); render();
      return;
    }
    for (const r of B.rows) r.blob = r.frames = null; dropJoined();
    $('batchSheet').classList.remove('open');
  };
  $('btnBatchShare').onclick = async () => {
    const files = B.joined ? [new File([B.joined.blob], B.joined.name, { type: 'video/mp4' })] : B.rows.filter(r => r.blob).map(r => new File([r.blob], r.outName, { type: 'video/mp4' }));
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
