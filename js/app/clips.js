// MacroCut: several clips at once. A folder's clips as big pictures: tap one and it's in the queue with the settings used
// last; the bar below changes that clip's settings (steadiness, light, sharpening, look). js/app/batch.js makes them.
// The folder comes from showDirectoryPicker (Chrome on Android from version 132), whose read access lasts while MacroCut is
// open and can be asked for again later; clips can also be picked one by one with the phone's own picker.
// Part of the app; js/app.js runs every part's init() in order.
import { Renderer } from '../gpu.js';
import { autoLight } from '../light.js';
import { baseOf, cloneLook, defaultLook, normLook, oneSided, resolveLook } from '../look.js';
import { cfgWords, clock, cloneCfg, filmedAt, isClip, normCfg, sameLook, setPreset, setSlider, sliderOf } from '../clipcfg.js';
import { clipKey, dropBatchCopies, loadProject, loadQueue, loadThumb, savedLooks, saveQueue, saveThumb } from '../store.js';
import { $, LEVELS, state, toast } from './base.js';
import { loadFile, pause } from './clip.js';
import { flushSave } from './history.js';
import { B, dropSecured, fileOf, keepOpen, openBatch, secure } from './batch.js';

const P = { items: [], dir: null, active: null, last: null, queue: null, cols: 2, openLook: null, token: null };
const LAST = 'macrocut.clipCfg', MADE = 'macrocut.clipMade', COLS = 'macrocut.clipCols';
const get = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } };
const put = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } };
const canFolder = () => 'showDirectoryPicker' in window;
const ticked = () => P.items.filter(i => i.cfg);

// ───────────── opening the page, a folder, or picked clips ─────────────
async function showPage() {
  pause(); $('clipsPage').style.display = 'flex'; document.body.classList.add('clips-open');
  P.openLook = state.clip ? cloneLook(state.look) : null;
  const back = P.editing; P.editing = null;
  if (!P.items.length) startView();
  syncBar(); makePics();
  if (back) { await flushSave(); back.key = null; checkEdit(back, true); }   // back from editing it by hand
}
function hidePage() { stopPlaying(); $('clipsPage').style.display = 'none'; document.body.classList.remove('clips-open'); }
async function startView() {
  $('clipsStart').style.display = ''; $('clipsGrid').innerHTML = ''; $('clipsTitle').textContent = 'Several clips'; $('clipsSub').textContent = '';
  $('btnClipsChoose').style.display = canFolder() ? '' : 'none';
  $('clipsStartHint').textContent = canFolder() ? 'Your camera\'s clips are usually in DCIM → Camera. Nothing leaves the phone.' : 'This browser can\'t open a whole folder, but you can pick many clips at once.';
  try { P.queue = P.queue || await loadQueue(); } catch (e) { /* none saved */ }
  const q = P.queue, left = q ? q.items.length : 0, b = $('btnClipsAgain');
  b.style.display = q && canFolder() ? '' : 'none';
  if (q) b.textContent = q.running && left ? `▶ Carry on: ${left} clip${left > 1 ? 's' : ''} left in ${q.dir.name}` : `📁 Open ${q.dir.name} again${left ? ` (${left} set up)` : ''}`;
}
async function chooseFolder() {
  if (!canFolder()) return pickClips();
  let dir; try { dir = await window.showDirectoryPicker({ id: 'macrocut' }); }
  catch (e) { if (e.name !== 'AbortError') toast(`Chrome couldn't open that folder: ${e.message}. Try "Pick clips one by one".`, 6000); return; }
  await openFolder(dir);
}
async function openAgain() {
  const q = P.queue; if (!q) return;
  try { if (await q.dir.queryPermission({ mode: 'read' }) !== 'granted' && await q.dir.requestPermission({ mode: 'read' }) !== 'granted') return; }
  catch (e) { toast('That folder can\'t be opened any more. Choose it again.', 4000); return; }
  const go = q.running && q.items.length;
  if (await openFolder(q.dir) && go && ticked().length) next(true);
}
async function openFolder(dir) {
  const token = P.token = {}; dropSecured();
  P.items = []; P.active = null; P.dir = dir; observer.disconnect(); wants.length = 0;
  $('clipsStart').style.display = 'none'; $('clipsGrid').innerHTML = ''; $('clipsTitle').textContent = dir.name; $('clipsSub').textContent = 'Looking for clips…'; syncBar();
  const found = [];
  try {
    for await (const h of dir.values()) {
      if (P.token !== token) return false;
      if (h.kind === 'file' && isClip(h.name)) { found.push({ name: h.name, handle: h, at: filmedAt(h.name), cfg: null }); if (found.length % 50 === 0) $('clipsSub').textContent = `Looking for clips… ${found.length}`; }
    }
    // (asking for a file's date is slow in a big folder, so only where the name doesn't give it)
    for (const it of found) if (it.at == null) { try { it.at = (await it.handle.getFile()).lastModified; } catch (e) { it.at = 0; } }
  } catch (e) { console.error(e); toast(`Couldn't read that folder: ${e.message || e}`, 6000); if (!found.length) { P.dir = null; startView(); return false; } }
  if (P.token !== token) return false;
  // settings made for this folder before
  let q = P.queue; try { q = q || await loadQueue(); if (q && !await q.dir.isSameEntry(dir)) q = null; } catch (e) { q = null; }
  if (q) { const by = new Map(q.items.map(x => [x.name, x.cfg])); for (const it of found) if (by.has(it.name)) it.cfg = normCfg(by.get(it.name)); }
  P.queue = { dir, items: [], running: !!(q && q.running), join: q && q.join };
  setItems(found); syncBar(); if (found.length) remember();
  if (!found.length) { $('clipsSub').textContent = 'No videos straight inside this folder'; $('clipsStart').style.display = ''; }
  return true;
}
function pickClips() { $('fileInput').value = ''; $('fileInput').click(); }
function pickedFiles(files) {
  if (B.running) return toast('Clips are already being made', 2000);
  P.token = {}; P.dir = null; P.active = null; observer.disconnect(); wants.length = 0;
  setItems(files.map(file => ({ name: file.name, file, at: filmedAt(file.name) ?? file.lastModified, cfg: cloneCfg(P.last) })), false);
  $('clipsStart').style.display = 'none'; $('clipsTitle').textContent = 'Your clips'; showPage(); setActive(P.items[0]);
  for (const it of P.items) checkEdit(it, true);
  secure(P.items, (i, p) => { P.securing = i == null ? null : `Copying clip ${i + 1} of ${P.items.length} into MacroCut so Android can't take it back… ${p}%`; syncBar(); });
}

// ───────────── the grid ─────────────
function setItems(items, newestFirst = true) {
  P.items = newestFirst ? items.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1)) : items;
  const g = $('clipsGrid'), frag = document.createDocumentFragment(); g.innerHTML = '';
  let day = null;
  for (const it of P.items) {
    const d = it.at ? new Date(it.at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : 'No date';
    if (newestFirst && d !== day) { day = d; const h = document.createElement('div'); h.className = 'clips-day'; h.textContent = d; frag.append(h); }
    const t = it.tile = document.createElement('button'); t.type = 'button'; t.className = 'clip-tile'; t.setAttribute('aria-label', it.name); t.item = it;
    t.innerHTML = '<span class="msg"></span><span class="len"></span><span class="made"></span><span class="set"></span><span class="tick"></span>';
    t.onclick = e => tap(it, e.target.classList.contains('tick'));
    frag.append(t); drawTile(it);
  }
  g.append(frag);
  for (const it of P.items) observer.observe(it.tile);
}
function drawTile(it) {
  const t = it.tile; if (!t) return;
  t.classList.toggle('on', !!it.cfg); t.classList.toggle('active', P.active === it); t.setAttribute('aria-pressed', String(!!it.cfg));
  t.querySelector('.len').textContent = it.dur ? clock(it.dur) : '';
  t.querySelector('.made').textContent = it.key && get(MADE, {})[it.key] ? '✓ made' : '';
  t.querySelector('.set').innerHTML = it.cfg ? cfgWords(it.cfg, true).map(w => `<span>${w}</span>`).join('') : '';
  drawLook(it);
}
// tapping a clip puts it in the queue and picks it for the bar; tapping it again takes it out
function tap(it, onTick) {
  if (P.playing && P.playing !== it) stopPlaying();
  if (it.cfg && (onTick || P.active === it)) {
    it.cfg = null; if (P.playing === it) stopPlaying();
    setActive(P.active === it ? null : P.active); drawTile(it);
  } else {
    if (!it.cfg) { it.cfg = cloneCfg(P.last); it.cfg.asIs = false; checkEdit(it, true); }
    setActive(it); if (it.edited == null) checkEdit(it);   // (settings from last time)
  }
  remember();
}
function setActive(it) { const was = P.active; P.active = it; if (was && was !== it) drawTile(was); if (it) drawTile(it); syncBar(); if (it && it.tile) requestAnimationFrame(() => it.tile.scrollIntoView({ block: 'nearest' })); }
// A clip edited by hand keeps that edit unless told otherwise. (Edits this queue saved itself don't count.)
// fresh: just put in the queue, or just edited; otherwise the choice made before stands.
async function checkEdit(it, fresh = false) {
  it.edited = it.edited || false;
  try {
    const key = it.key = it.key || clipKey(await fileOf(it)), p = await loadProject(key), made = get(MADE, {})[key] || 0;
    it.edited = !!(p && p.savedAt > made);
    if (it.cfg && it.edited && fresh) { it.cfg.asIs = true; remember(); }
    drawTile(it); if (P.active === it) syncBar();
  } catch (e) { console.warn('no saved edit', e); }
}

// ── small pictures: one at a time (they share the phone's video decoder), nearest the screen first, kept for next time ──
const wants = []; let making = false;
const observer = new IntersectionObserver(es => {
  for (const e of es) {
    const it = e.target.item, k = wants.indexOf(it);
    if (e.isIntersecting) { if (!it.pic && (it.noPic || 0) < 2 && k < 0) wants.push(it); } else if (k >= 0) wants.splice(k, 1);
  }
  makePics();
}, { root: null, rootMargin: '400px 0px' });
async function makePics() {
  if (making) return; making = true;
  try {
    while (wants.length && !B.running && $('clipsPage').style.display !== 'none') {
      const it = wants.shift();
      try {
        const file = await fileOf(it); it.key = it.key || clipKey(file);
        let t = null; try { t = await loadThumb(it.key); } catch (e) { /* not kept */ }
        if (!t) { t = await picOf(file); saveThumb(it.key, t).catch(() => {}); }
        it.dur = t.dur; it.w = t.w; it.h = t.h; it.pic = new Image(); it.pic.src = URL.createObjectURL(t.blob); await it.pic.decode();
        it.tile.prepend(it.pic); it.tile.querySelector('.msg').textContent = '';
      } catch (e) { console.warn('no picture of', it.name, e); it.noPic = (it.noPic || 0) + 1; it.tile.querySelector('.msg').textContent = it.name; }
      drawTile(it); if (P.active === it) syncBar();
    }
  } finally { making = false; }
}
let picVideo = null;
async function picOf(file) {
  const v = picVideo = picVideo || Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto' });
  if (!v.isConnected) { v.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0'; document.body.append(v); }
  const url = URL.createObjectURL(file);
  const until = ev => new Promise((res, rej) => {
    const off = () => { clearTimeout(t); v.removeEventListener(ev, ok); v.removeEventListener('error', bad); }, ok = () => { off(); res(); }, bad = () => { off(); rej(new Error('can\'t be played')); };
    const t = setTimeout(() => { off(); rej(new Error('too slow')); }, 10000); v.addEventListener(ev, ok); v.addEventListener('error', bad);
  });
  try {
    let w = until('loadedmetadata'); v.src = url; await w;
    // a third of the way in: the start is often still searching for focus
    w = until('seeked'); v.currentTime = Math.max(0.01, v.duration / 3); await w;
    const k = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight)), c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k); c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return { dur: v.duration, w: v.videoWidth, h: v.videoHeight, blob: await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('no picture')), 'image/jpeg', 0.82)) };
  } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
}

// ── the picture with the clip's look on it (its exposure, colour, Auto light as judged from this one frame) ──
let R = null;
function drawLook(it) {
  const old = it.tile.querySelector('canvas');
  if (!it.cfg || !it.pic || it.cfg.asIs) { if (old) old.remove(); it.drawn = null; return; }
  const c = it.cfg, key = JSON.stringify([c.look, c.auto || c.spider]); if (it.drawn === key && old) return;
  try {
    const W = it.pic.naturalWidth & ~1, H = it.pic.naturalHeight & ~1;
    if (!R || R.gl.isContextLost()) R = new Renderer(typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : document.createElement('canvas'));
    const M = new Float32Array([1, 0, 0, 0]), info = { texW: W, texH: H, dispW: W, dispH: H, rot: 0, hdr: 0 };
    R.setSize(W, H); R.upload(it.pic, info, false);
    let L = cloneLook(c.look);
    if (c.auto || c.spider) {   // (roughly: the spider itself is only found when the clip is made)
      const base = JSON.stringify([L.preset, L.off]);
      if (!it.auto || it.auto.base !== base) {
        R.render(M, null, { raw: true }); const rgb = new Uint8Array(W * H * 4), gl = R.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, rgb);
        const r = autoLight([{ rgb, subj: null, w: W, h: H }], L.off ? { preset: null, adj: {} } : L); it.auto = { base, adj: r ? r.adj : {} };
      }
      if (L.off) L = { preset: null, off: false, adj: {} };
      const e = L.adj.exposure || 0; Object.assign(L.adj, it.auto.adj); L.adj.exposure = Math.max(-1, Math.min(1, (L.adj.exposure || 0) + e));
    }
    R.render(M, resolveLook(L), { pxScale: 1 });
    const cv = old || document.createElement('canvas'); cv.width = W; cv.height = H; cv.getContext('2d').drawImage(R.canvas, 0, 0);
    if (!old) it.pic.after(cv);
    it.drawn = key;
  } catch (e) { console.warn('look preview failed', e); if (old) old.remove(); }
}

// ── ▶ play the clip as filmed, in its place in the grid ──
function stopPlaying() { const it = P.playing; if (!it) return; P.playing = null; const v = it.tile.querySelector('video'); if (v) { const u = v.src; v.removeAttribute('src'); v.load(); v.remove(); URL.revokeObjectURL(u); } syncBar(); }
async function togglePlay() {
  const it = P.active; if (!it) return; if (P.playing) return stopPlaying();
  try {
    const f = await fileOf(it), v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, loop: true }); v.src = URL.createObjectURL(f);
    P.playing = it; it.tile.querySelector('.set').before(v); await v.play();
  } catch (e) { if (e.name !== 'AbortError') { stopPlaying(); toast('This clip can\'t be played here', 2500); } }
  syncBar();
}

// ───────────── the settings bar ─────────────
function changed(f) {
  const it = P.active; if (!it || !it.cfg) return;
  it.cfg.asIs = false; f(it.cfg); P.last = cloneCfg(it.cfg); put(LAST, P.last);
  drawTile(it); syncBar(); remember();
}
const pill = (label, on, go) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'pill-btn' + (on ? ' active' : ''); b.textContent = label; b.onclick = go; return b; };
function syncBar() {
  const n = ticked().length, it = P.active, c = it && it.cfg, secs = ticked().reduce((x, i) => x + (i.dur || 0), 0);
  if (P.items.length) $('clipsSub').textContent = P.securing || (n ? `${n} of ${P.items.length} set up${secs ? ` · ${clock(secs)}` : ''}` : `${P.items.length} clips · tap the ones to make`);
  $('clipsFoot').style.display = n ? '' : 'none'; $('btnClipsNext').textContent = `Next: make ${n} clip${n === 1 ? '' : 's'}`;
  $('btnClipsSame').style.display = c && n > 1 ? '' : 'none'; $('btnClipsSame').textContent = `Same for all ${n}`;
  $('clipsBar').style.display = c ? '' : 'none'; if (!c) return;
  $('clipsBar').classList.toggle('as-is', c.asIs);
  $('clipsWho').textContent = it.name; $('btnClipPlay').textContent = P.playing === it ? '⏸ Stop' : '▶ Play';
  $('btnClipAsIs').style.display = it.edited ? '' : 'none'; $('btnClipAsIs').classList.toggle('active', c.asIs);
  $('clipLevel').replaceChildren(...[['off', 'Off'], ...Object.entries(LEVELS).map(([k, v]) => [k, v.label])].map(([k, l]) => pill(l, !c.asIs && c.level === k, () => changed(x => { x.level = k; }))));
  $('btnClipEven').classList.toggle('active', !c.asIs && c.even); $('btnClipAuto').classList.toggle('active', !c.asIs && c.auto); $('btnClipSpider').classList.toggle('active', !c.asIs && c.spider);
  for (const [id, key] of [['clipExposure', 'exposure'], ['clipSharpen', 'cas']]) {
    const el = $(id), v = sliderOf(c, key), one = oneSided(key, baseOf(c.look.off ? null : c.look)), lo = one ? 0 : -100;
    el.min = lo; el.value = Math.max(lo, v); el.closest('.look-row').classList.toggle('two-sided', !one);
    const px = q => `calc(11px + (100% - 22px) * ${(q - lo) / (100 - lo)})`; el.style.setProperty('--f0', px(Math.min(0, v))); el.style.setProperty('--f1', px(Math.max(0, v)));
    $('v-' + id).textContent = v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0';
  }
  const box = $('clipLooks'), x = box.scrollLeft, mine = savedLooks(), full = [...(P.openLook ? [['Like the clip in the editor', P.openLook]] : []), ...mine.map(m => [m.name, normLook(m.look)])];
  const hit = full.findIndex(([, L]) => !sameLook(L, defaultLook()) && sameLook(L, c.look));
  box.replaceChildren(...[['natural', 'Natural'], ['pop', 'Spood pop'], ['uv', 'UV glow'], ['off', 'As filmed']].map(([k, l]) => pill(l, !c.asIs && hit < 0 && (k === 'off' ? c.look.off : !c.look.off && c.look.preset === k), () => changed(q => setPreset(q, k)))),
    ...full.map(([l, L], i) => pill(l, !c.asIs && i === hit, () => changed(q => { q.look = cloneLook(L); }))));
  box.scrollLeft = x;
}

// ───────────── remembering the queue ─────────────
let remTimer = null;
function remember(now = false) {
  if (!P.dir || !P.queue) return; clearTimeout(remTimer);
  const go = () => { P.queue.items = ticked().filter(i => !(B.running && (i.state === 'done' || (B.joined && i.state === 'made')))).map(i => ({ name: i.name, cfg: i.cfg })); return saveQueue({ ...P.queue }).catch(e => console.warn('queue not saved', e)); };
  if (now) return go(); remTimer = setTimeout(go, 400);
}
function next(again = false) {
  stopPlaying(); const rows = ticked(); if (!rows.length) return;
  openBatch(rows, P.dir, again && P.queue && P.queue.join);
}

export function initClips() {
  P.last = normCfg(get(LAST, null)); P.last.asIs = false; P.cols = get(COLS, 2); $('clipsGrid').style.setProperty('--cols', P.cols);
  // one clip opens it for editing; several go into the grid
  $('fileInput').onchange = e => {
    const fs = [...(e.target.files || [])];
    if (fs.length > 1) pickedFiles(fs);
    else if (fs[0]) { hidePage(); loadFile(fs[0]).then(() => { if (!P.items.some(i => i.src)) dropBatchCopies(keepOpen()); }); }
  };
  for (const id of ['btnClips', 'btnClips2', 'btnBatchPick']) $(id).onclick = e => { e.stopPropagation(); showPage(); };
  $('btnClipsClose').onclick = hidePage;
  $('btnClipsFolder').onclick = () => { stopPlaying(); if (canFolder()) chooseFolder(); else pickClips(); };
  $('btnClipsChoose').onclick = chooseFolder; $('btnClipsPick').onclick = pickClips; $('btnClipsAgain').onclick = openAgain;
  $('btnClipsCols').onclick = () => { P.cols = P.cols % 3 + 1; put(COLS, P.cols); $('clipsGrid').style.setProperty('--cols', P.cols); if (P.active) P.active.tile.scrollIntoView({ block: 'nearest' }); };
  $('btnClipEven').onclick = () => changed(c => { c.even = !c.even; });
  $('btnClipAuto').onclick = () => changed(c => { c.auto = !c.auto; if (c.auto) c.spider = false; });
  $('btnClipSpider').onclick = () => changed(c => { c.spider = !c.spider; if (c.spider) c.auto = false; });
  $('btnClipAsIs').onclick = () => { const it = P.active; it.cfg.asIs = !it.cfg.asIs; drawTile(it); syncBar(); remember(); };
  for (const [id, key] of [['clipExposure', 'exposure'], ['clipSharpen', 'cas']]) {
    $(id).addEventListener('input', e => changed(c => setSlider(c, key, +e.target.value)));
    $(id).addEventListener('dblclick', () => changed(c => setSlider(c, key, 0)));
  }
  $('btnClipsSame').onclick = () => {
    const from = P.active.cfg; let kept = 0;
    for (const it of ticked()) if (it !== P.active) { if (it.edited && it.cfg.asIs) { kept++; continue; } it.cfg = cloneCfg(from); it.cfg.asIs = false; drawTile(it); }
    remember(); toast(kept ? `Done. ${kept} clip${kept > 1 ? 's' : ''} you edited by hand kept as they were.` : 'All set the same', 2500);
  };
  $('btnClipEdit').onclick = async () => {
    const it = P.active; stopPlaying();
    try { const f = await fileOf(it); P.editing = it; hidePage(); await loadFile(f); } catch (e) { toast('This clip can\'t be read any more. Choose the folder again.', 4000); }
  };
  $('btnClipPlay').onclick = togglePlay;
  $('btnClipsNext').onclick = () => next();
  B.onStart = () => { if (P.queue && P.dir) { P.queue.running = true; P.queue.join = { on: B.join, match: B.match, crop: B.crop, res: B.res, order: B.rows.map(r => r.name), ref: B.ref && B.ref.name }; remember(true); } };
  // a finished clip leaves the queue straight away, so what's left is right even if the phone closes MacroCut
  B.onDone = async r => {
    const made = get(MADE, {}); made[r.key] = Date.now() + 3000; put(MADE, made);   // (its edit saves a moment later)
    await remember(true);
  };
  B.onFinish = () => {
    for (const r of B.rows) if (r.state === 'done' || (B.joined && r.state === 'made')) { r.cfg = null; r.edited = null; }
    if (P.queue) P.queue.running = false;
    P.active = null; for (const it of P.items) drawTile(it); remember(true); syncBar(); makePics();
  };
  // a run that was cut short: say so on the first screen
  loadQueue().then(q => { P.queue = P.queue || q; if (q && q.running && q.items.length && canFolder()) $('btnClips2').textContent = `▶ Carry on: ${q.items.length} clips still to make`; }).catch(() => {});
  window.__macrocutBatch = { state: B, page: P, openFolder, picked: pickedFiles };   // tests
}
