// MacroCut: Export sheet, keeping the last video, speed test settings and the speed report.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { resolveLook } from '../look.js';
import { conformRate, conformSegments, fitReplays, joinCount, lookAt, outDuration, withFreezes, withReplays } from '../core.js';
import { buildTimeline, exportClip, hevcHardware, probeCaps } from '../engine.js';
import { BUCKET_WORDS } from '../stopwatch.js';
import { saveLastExport, loadLastExport, copyRange } from '../store.js';
import { holdPage } from './guard.js';
import { wasHidden, resetHidden, bytesNeeded } from '../media.js';
import { $, DEST, LEVELS, RES, activeFreezes, activeReplays, darkMode, debandFn, evenOn, exportDims, fitted, joinsFor, lookOff, withSpot, silentBits, outputDims, persist, planDirty, recompute, state, stripesOn, targetBitrate, toast } from './base.js';
import { keepAwake, parkVideo, pause } from './clip.js';
import { pills, speedLabel } from './controls.js';
import { cleanedForExport } from './sound.js';
import { download, ensureAnalysis, stem } from './stills.js';

// ───────────── export ─────────────
let lastDiag = null, testShown = false;   // speed report of the last export; hidden speed test settings shown
let exportAbort = null, exportResult = null, madeLast = null;   // madeLast: the size the video just made was made for
let runExportFn = null;   // set in initExport(): the export itself, also used by a batch (js/app/batch.js)
// One export of the clip that's open, for a batch: { ok, name, blob, secs } when done, { ok: false, error } when it
// failed, null when cancelled. opt: { onProgress(p), save(blob, name) → where it went, part: true for a piece of a joined video }. No per-clip chime; the batch chimes once at the end.
const batchExport = (k, opt = {}) => runExportFn(k, { ...opt, batch: true });
const stopExport = () => { if (exportAbort) exportAbort.abort(); };
const FOCUS_HINT = {
  off: 'For a still spider filmed while you lean in and out: every part that comes into focus can stay sharp.',
  build: '<b>Build up:</b> as the focus moves through the spider, each part stays sharp once it has been in focus. Anything that moves (palps, legs, a head turn) shows as filmed, so nothing ghosts. Export takes longer.',
  full: '<b>Sharp from the start:</b> each still pose is sharp from its first frame, using the sharpest moments from later on too. MacroCut reads the clip twice, so export takes more than twice as long.',
};
const FOCUS_NOTE = ' Each spot shows its sharpest moment, so the result blends moments rather than showing one instant.';
function exportFps() {
  if (state.exp.fps !== 'auto') return parseInt(state.exp.fps, 10);
  const f = state.clip.fps;
  // every frame once: if every part plays at one slowed speed whose real frames per second land on a standard rate
  const sps = new Set(state.segments.map(x => x.speed != null ? x.speed : state.speed));
  if (sps.size === 1) { const sp = [...sps][0], r = sp < 0.999 ? conformRate(sp, f) : null; if (r) return r; }
  return Math.min(60, Math.max(24, Math.round(f)));
}
// The parts as the export plays them. held: with freezes as held parts (the frozen frame's own slot of the clip, stretched
// by the freeze: core.js withFreezes). segs: slow-motion replays put in too (withReplays), and slowed parts whose real
// frames land on the export's frame rate playing every frame once (conformSegments).
function exportParts(fps) {
  const T = state.clip.times, held = withFreezes(state.segments.slice().sort((a, b) => a.start - b.start).map(x => ({ ...x, look: x.look ? resolveLook(x.look) : undefined })), state.freezes, T, state.speed);
  const segs = conformSegments(withReplays(held, state.replays, T, state.speed), state.speed, T, fps);
  return { held, segs: activeReplays().length ? fitReplays(segs, state.speed, fps) : segs };
}
function renderExportOptions() {
  const g = $('resGroup'); g.innerHTML = '';
  const seen = new Set();
  if (!RES[state.exp.res]) state.exp.res = 'source';
  for (const k of ['source', '1440', '1080', '720']) {
    const [w, h] = outputDims(RES[k]);
    if (seen.has(`${w}x${h}`)) { if (state.exp.res === k) state.exp.res = 'source'; continue; }
    seen.add(`${w}x${h}`);
    const b = document.createElement('button'); b.className = 'pill-btn' + (state.exp.res === k ? ' active' : '');
    b.dataset.res = k; b.title = `${w}×${h}`;
    b.textContent = DEST[k].name(Math.min(w, h));
    b.onclick = () => { state.exp.res = k; persist(); renderExportOptions(); };
    g.appendChild(b);
  }
  {
    const [w, h] = exportDims(), mbps = targetBitrate(w, h, exportFps(), state.exp.res) / 1e6;
    $('resHint').textContent = `${DEST[state.exp.res].hint} ${w}×${h}, about ${Math.round(mbps * 60 / 8 / 10) * 10 || Math.round(mbps * 60 / 8)} MB a minute.`;
  }
  pills('fpsGroup', 'fps', state.exp.fps);
  // HEVC: only for the YouTube sizes (Reddit and messages want H.264 everywhere), only with a hardware HEVC encoder
  {
    const [w, h] = exportDims(), want = HEVC_SIZES.has(state.exp.res), fps = exportFps();
    $('expHevc').checked = !!state.exp.hevc;
    if (!want) $('hevcRow').style.display = 'none';
    else hevcUsable(w, h, fps).then(ok => { if (HEVC_SIZES.has(state.exp.res)) $('hevcRow').style.display = ok ? '' : 'none'; });
  }
  $('expAudio').checked = state.exp.audio;
  $('expClean').checked = !!state.exp.clean;
  if (!FOCUS_HINT[state.exp.focus]) state.exp.focus = 'off';
  pills('focusGroup', 'focus', state.exp.focus);
  $('focusHint').innerHTML = FOCUS_HINT[state.exp.focus] + (state.exp.focus !== 'off' ? FOCUS_NOTE : '');
  $('expAudio').disabled = !state.clip.audio;
  const nj = state.joins ? joinCount(state.segments, state.clip.times) : 0, jn = nj ? joinsFor(exportFps(), ...exportDims()) : null;
  const nrp = activeReplays().length;
  const total = nrp ? buildTimeline(state.clip, exportParts(exportFps()).segs, state.speed, exportFps(), { joins: joinsFor(exportFps(), ...exportDims()) }).duration
    : outDuration(state.segments, state.speed, state.freezes, state.clip.times) - (jn ? nj * jn.n / exportFps() : 0), nfz = activeFreezes().length, quiet = silentBits();
  const speeds = new Set(state.segments.map(x => x.speed != null ? x.speed : state.speed));
  const fpsNow = exportFps(), everyFrame = [...speeds].some(sp => sp < 0.999 && conformRate(sp, state.clip.fps) === fpsNow);
  $('exportSummary').textContent = `${total.toFixed(1)} s · ${fpsNow} fps${everyFrame ? ' (every frame once)' : ''} · ${stripesOn() ? 'flicker stripes removed · ' : ''}${evenOn() ? 'brightness evened out · ' : ''}${state.analysis && state.stab.on ? `steadied (${LEVELS[state.stab.level].label}${darkMode() ? ', black background' : ''})` : 'not steadied'} · ${state.exp.clean ? 'extra clean · ' : ''}${state.clip.audio && state.exp.audio ? `${state.sound.on ? 'clean sound' : 'sound'}${quiet ? ` (${quiet} silent)` : ''} · ` : 'no sound · '}${state.exp.focus !== 'off' ? `focus ${state.exp.focus === 'full' ? 'sharp from the start' : 'build-up'} · ` : ''}${speeds.size > 1 ? 'mixed speeds' : speedLabel([...speeds][0]) + ' speed'}${state.segments.some(x => x.look) ? ' · per-part looks' : ''}${nfz ? ` · ${nfz} freeze${nfz > 1 ? 's' : ''}` : ''}${nrp ? ` · ${nrp} slow-motion replay${nrp > 1 ? 's' : ''}` : ''}${state.joins ? ` · soft joins${nj ? ` (${nj} dissolve${nj > 1 ? 's' : ''})` : ''}, fade in and out` : ''}${testOn() ? ' · speed test settings on' : ''}`;
  renderTestSettings();
}
const HEVC_SIZES = new Set(['source', '1440']);
// the codec an export at size k uses: HEVC when it's switched on, the size is a YouTube one and the phone has it
// (an HEVC export that had to fall back to H.264 switches HEVC off for this Chrome version: no retrying every time)
const hevcBroken = () => testGet('macrocut.hevcBroken') === chromeMajor();
const hevcUsable = (w, h, fps) => hevcBroken() ? Promise.resolve(false) : hevcHardware(w, h, fps);
async function codecFor(k, w, h, fps) { return state.exp.hevc && HEVC_SIZES.has(k) && await hevcUsable(w, h, fps) ? 'hevc' : 'avc'; }
// ── never lose a finished video: it saves itself, stays one tap away, and survives closing or reloading ──
let lastExport = null;
function keepLast(blob, name) { lastExport = { blob, name, at: Date.now() }; saveLastExport(lastExport).catch(e => console.warn('could not keep last export', e)); }
function renderLastExport() {
  const box = $('lastExport');
  if (!lastExport) { box.style.display = 'none'; return; }
  box.style.display = 'flex';
  const when = new Date(lastExport.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  $('lastExportInfo').innerHTML = `<b>Your last video</b>: ${lastExport.name} · ${(lastExport.blob.size / 1e6).toFixed(1)} MB · ${when}`;
  $('btnLastShare').style.display = navigator.canShare ? '' : 'none';
}
async function shareVideo(blob, name) {
  const file = new File([blob], name, { type: 'video/mp4' });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: name }); else toast('Sharing not supported here, use Save', 2000); }
  catch (e) { if (e.name !== 'AbortError') toast('Share failed: ' + e.message, 2500); }
}
// Tell the user it's finished: buzz, chime, and a phone notification if MacroCut isn't on screen.
let chimeCtx = null;
function prepareAlerts() {
  try { chimeCtx = chimeCtx || new (window.AudioContext || window.webkitAudioContext)(); chimeCtx.resume(); } catch (e) { /* no audio */ }
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); } catch (e) { /* not supported */ }
}
function finishedAlert(ok, msg) {
  try { navigator.vibrate && navigator.vibrate(ok ? [180, 90, 180] : [500]); } catch (e) { /* not allowed */ }
  try {
    if (chimeCtx) {
      const t = chimeCtx.currentTime;
      for (const [f, d] of ok ? [[880, 0], [1320, 0.16]] : [[330, 0]]) {
        const o = chimeCtx.createOscillator(), g = chimeCtx.createGain();
        o.frequency.value = f; g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.25, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.5);
        o.connect(g).connect(chimeCtx.destination); o.start(t + d); o.stop(t + d + 0.55);
      }
    }
  } catch (e) { /* no audio */ }
  try {
    if (document.visibilityState === 'hidden' && 'Notification' in window && Notification.permission === 'granted' && navigator.serviceWorker)
      navigator.serviceWorker.ready.then(r => r.showNotification(ok ? 'MacroCut: video ready' : 'MacroCut: export stopped', { body: msg, tag: 'macrocut-export' })).catch(() => {});
  } catch (e) { /* not supported */ }
}

function setExportUI(mode) {
  if (mode === 'options') renderLastExport(); else $('lastExport').style.display = 'none';
  $('exportOptions').style.display = mode === 'options' ? 'flex' : 'none';
  $('exportProgress').style.display = mode === 'options' ? 'none' : 'flex';
  $('btnExportGo').style.display = mode === 'options' ? '' : 'none';
  $('btnSave').style.display = mode === 'done' ? '' : 'none';
  $('btnShare').style.display = mode === 'done' && navigator.canShare ? '' : 'none';
  $('btnExportCancel').textContent = mode === 'running' ? 'Cancel' : 'Close';
  $('btnDiag').style.display = (mode === 'done' || mode === 'error') && lastDiag ? '' : 'none';
  // one tap to the Reddit size after a bigger export (not offered when the clip is no bigger than Reddit's size)
  const reddit = mode === 'done' && madeLast !== '1080' && redditSmaller();
  $('btnReddit').style.display = reddit ? '' : 'none';
  if (reddit) {
    const [w, h] = outputDims(RES['1080']), secs = outDuration(state.segments, state.speed, state.freezes, state.clip.times, state.replays);
    const mb = targetBitrate(w, h, exportFps(), '1080') * secs / 8e6;
    $('btnReddit').textContent = `Also make a Reddit copy (1080p, about ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB)`;
  }
}
function redditSmaller() {
  const [w, h] = outputDims(RES['1080']), [sw, sh] = outputDims(RES.source);
  return w * h < sw * sh;
}

// ───────────── speed test settings + speed report ─────────────
// Hidden settings for working out what limits export speed on the phone (hold the word "Export" to show them), and
// a one-line report of an export (copied to paste back to Claude). Nothing here changes a normal export.
function testGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function testSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } }
function testRoute() { const v = testGet('macrocut.out'); return v === 'canvas' || v === 'gpu' ? v : 'auto'; }   // auto is the normal setting
function testSize() { return testGet('macrocut.brmode') === 'variable' ? 'variable' : 'constant'; }   // strict is the normal setting
function testOn() { return testRoute() !== 'auto' || testSize() !== 'constant'; }

// ───────────── which way frames go to the encoder ─────────────
// Route A: the GPU packs each finished frame as I420 and the page reads it back. Route B: the browser converts the
// frame itself. Which is faster depends on the phone and its Chrome: on the test-lab S25 Ultra (12 Dec) A was 24%
// faster, on Brendan's (Chrome 158, 16 Dec) reading back took 25 of every 34 ms and B was 50% faster (at the
// encoder's own limit). So the first export at each size on a new Chrome races both on a second of the clip (A, B,
// A: drift cancels) and remembers the winner. Bump RACE_V when a change could move the result.
const RACE_V = 1, PICK_KEY = 'macrocut.routePick';
const chromeMajor = () => { const v = (navigator.userAgentData && navigator.userAgentData.brands || []).find(b => /Chrome|Chromium/.test(b.brand)); return v ? v.version : ((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || '?'); };
const sizeClass = (w, h) => w * h >= 6e6 ? '4k' : w * h >= 3e6 ? '1440' : 'hd';
const pickKey = (w, h, codec = 'avc') => `${RACE_V}|${chromeMajor()}|${sizeClass(w, h)}${codec === 'hevc' ? '|hevc' : ''}`;
function routePicks() { try { return JSON.parse(testGet(PICK_KEY) || '{}') || {}; } catch (e) { return {}; } }
export function forgetRoutePicks() { testSet(PICK_KEY, null); }
// Resolves 'gpu' or 'canvas' (or null when cancelled). plan: the export's own plan; clip: what it reads from.
async function pickRoute(clip, plan, w, h, signal, say) {
  const key = pickKey(w, h, plan.codec), known = routePicks()[key];
  if (known && (known.route === 'gpu' || known.route === 'canvas')) return { route: known.route, race: known, fresh: false };
  const s0 = plan.segments.find(x => !x.freeze) || plan.segments[0], win = Math.min(1, s0.end - s0.start);   // race on moving frames, not a held one
  if (!(win >= 0.5)) return { route: 'gpu', race: null, fresh: false };   // too short to race: the usual route
  const racePlan = { ...plan, segments: [{ ...s0, end: s0.start + win }], audio: false, sound: null, focus: null, C: null, denoise: false, joins: null };
  const fpsOf = async route => {
    const r = await exportClip(clip, { ...racePlan, route }, { signal, onProgress: () => {} });
    if (!r) return null;
    return r.frames / (r.timing.clock.total / 1000);
  };
  say('Finding the faster way to make videos on this phone (only the first time at this size, a few seconds)…');
  const a1 = await fpsOf('gpu'); if (a1 == null) return null;
  const b = await fpsOf('canvas'); if (b == null) return null;
  const a2 = await fpsOf('gpu'); if (a2 == null) return null;
  const a = (a1 + a2) / 2, route = b > a * 1.05 ? 'canvas' : 'gpu';   // a near-tie keeps route A
  const race = { route, a: round(a), b: round(b), at: new Date().toISOString().slice(0, 10) };
  testSet(PICK_KEY, JSON.stringify({ ...routePicks(), [key]: race }));
  return { route, race, fresh: true };
}
function renderTestSettings() {
  if (!$('testSettings')) return;
  $('testSettings').style.display = testShown || testOn() ? 'flex' : 'none';
  pills('routeGroup', 'route', testRoute()); pills('sizeGroup', 'size', testSize());
}
const round = (v, d = 1) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
// screen refresh rate (60 / 120 Hz changes how fast Chrome lets the decoder run), from a few animation frames
const screenHz = () => new Promise(res => {
  if (document.visibilityState === 'hidden') return res(null);
  const ts = []; let n = 0;
  const step = t => { ts.push(t); if (++n < 31) requestAnimationFrame(step); else { const d = ts.slice(1).map((x, i) => x - ts[i]).sort((a, b) => a - b); res(Math.round(1000 / d[d.length >> 1])); } };
  requestAnimationFrame(step); setTimeout(() => res(null), 2000);
});
// One export as one line of JSON: what was made, how fast, where every moment went (shares add up to 100), what
// this phone's encoders could do instead. Built in the background; the button waits for it.
function speedReport(res, { w, h, fps, secs, test, made = state.exp.res, error = null }) {
  const clip = state.clip, C = res && res.timing && res.timing.clock;
  const ver = (navigator.userAgentData && navigator.userAgentData.brands || []).find(b => /Chrome|Chromium/.test(b.brand));
  return (async () => {
    const [caps, hz, cache] = await Promise.all([
      probeCaps(w, h, fps).catch(e => ({ error: String(e) })), screenHz(),
      (self.caches ? caches.keys() : Promise.resolve([])).then(k => k.find(x => x.startsWith('macrocut-')) || null).catch(() => null)]);
    const outSecs = res ? res.frames / fps : null;
    const r = {
      report: 'macrocut-speed-1', app: cache, at: new Date().toISOString(),
      chrome: ver ? ver.version : ((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || null),
      cores: navigator.hardwareConcurrency || null, memGB: navigator.deviceMemory || null, screenHz: hz,
      clip: clip && { w: clip.dispW, h: clip.dispH, fps: round(clip.fps), codec: clip.codec, secs: round(clip.duration), mbps: round(clip.file.size * 8 / clip.duration / 1e6) },
      asked: { w, h, fps, made, codec: state.exp.hevc ? 'hevc' : 'avc', route: test.route, routeUsed: test.routeUsed || null, race: test.race || null, size: test.size, steadied: !!(state.analysis && state.stab.on), level: state.stab.level, clean: !!state.exp.clean, focus: state.exp.focus, inBetween: !!state.smoothSlow, sound: !!(state.exp.audio && clip && clip.audio), soundCleaned: !!(state.sound.on && state.exp.audio) },
      wallS: round(secs),
    };
    if (res) {
      Object.assign(r, {
        out: { frames: res.frames, secs: round(outSecs, 2), codec: res.codec, hw: res.hardware, route: res.route, size: res.bitrateMode, targetMbps: round(res.bitrate / 1e6), mbps: round(res.blob.size * 8 / outSecs / 1e6), MB: round(res.blob.size / 1e6), sound: !res.hasAudio ? 'none' : res.soundCodec === 'opus' ? 'opus' : res.soundCleaned || res.slowSilent ? 'aac' : 'copied', rebuilt: res.rebuilt },
        fps: C ? round(res.frames / (C.total / 1000)) : null,
        pct: C ? Object.fromEntries(Object.entries(C.ms).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, round(100 * v / C.total)])) : null,
        ms: C ? Object.fromEntries(Object.entries(C.ms).map(([k, v]) => [k, Math.round(v)])) : null,
        side: C ? Object.fromEntries(Object.entries(C.side).map(([k, v]) => [k, round(v)])) : null,
      });
    }
    r.caps = caps;
    if (error) r.error = error;
    return r;
  })();
}

export { batchExport, exportFps, finishedAlert, keepLast, prepareAlerts, shareVideo, stopExport };

export function initExport() {
  document.querySelectorAll('#fpsGroup .pill-btn').forEach(b => b.onclick = () => { state.exp.fps = b.dataset.fps; persist(); renderExportOptions(); });
  document.querySelectorAll('#focusGroup .pill-btn').forEach(b => b.onclick = () => { state.exp.focus = b.dataset.focus; persist(); renderExportOptions(); });
  $('expAudio').onchange = e => { state.exp.audio = e.target.checked; persist(); };
  $('expHevc').onchange = e => { state.exp.hevc = e.target.checked; persist(); renderExportOptions(); };
  $('expClean').onchange = e => { state.exp.clean = e.target.checked; persist(); renderExportOptions(); };     // { blob, name, at }
  loadLastExport().then(x => { if (x && x.blob && !lastExport) { lastExport = x; renderLastExport(); } }).catch(() => {});
  $('btnLastSave').onclick = () => { if (lastExport) { download(lastExport.blob, lastExport.name); toast('Saving to your phone\'s Downloads', 2000); } };
  $('btnLastShare').onclick = () => lastExport && shareVideo(lastExport.blob, lastExport.name);
  $('btnExport').onclick = () => {
    if (!state.clip) return;
    pause(); if (!state.stab.on) toast('Tip: switch on Stabilise first for a steadier video', 2500);
    if (state.analysing) return toast('Wait for the shake measurement to finish', 2000);
    if (planDirty) recompute();
    setExportUI('options'); renderExportOptions(); $('exportSheet').classList.add('open');
  };
  $('btnExportCancel').onclick = () => {
    if (exportAbort) { exportAbort.abort(); return; }
    $('exportSheet').classList.remove('open');
  };
  $('btnExportGo').onclick = () => runExport(state.exp.res);
  // after a bigger export: the same edit again at Reddit's size, without changing the size chosen for next time
  $('btnReddit').onclick = () => runExport('1080');
  runExportFn = runExport;
  // Leaving the page loses a video that's still being made, so Back stays in MacroCut meanwhile (a batch holds the
  // page itself, for all its clips).
  async function runExport(k, opt = {}) {
    const release = opt.batch ? () => {} : holdPage('Your video is still being made, so Back is switched off until it\'s done. To stop it, tap Cancel.');
    try { return await renderOnce(k, opt); } finally { release(); }
  }
  async function renderOnce(k, opt) {
    if (!RES[k]) k = 'source';
    const dest = DEST[k] || {}, [w, h] = state.fit ? [state.fit.w, state.fit.h] : outputDims(RES[k]), fps = exportFps();
    setExportUI('running'); $('exportBar').style.width = '0';
    $('exportMsg').textContent = `Rendering ${w}×${h} @ ${fps} fps…`;
    prepareAlerts(); resetHidden();
    // focus build-up follows the spider with the shake measurement: make sure it exists (before the preview is parked)
    const focus = state.exp.focus !== 'off' ? state.exp.focus : null;
    if (focus && !state.analysis) {
      $('exportMsg').textContent = 'Focus build-up: measuring how the spider and camera move first…';
      if (!await ensureAnalysis('Measuring movement for focus build-up…')) {
        $('exportMsg').textContent = 'Couldn\'t measure the clip\'s movement, which focus build-up needs. Try again, or switch focus build-up off.';
        setExportUI('error'); return { ok: false, error: 'couldn\'t measure the movement' };
      }
    }
    // cleaned sound: wait for the clean-up of the current settings (usually long done)
    let sound = null;
    if (state.sound.on && state.clip.audio && state.exp.audio) {
      sound = await cleanedForExport(() => { $('exportMsg').textContent = 'Cleaning up the sound first…'; });
      if (!sound) toast('Sound clean-up didn\'t finish, so this video keeps the original sound.', 4000);
      $('exportMsg').textContent = `Rendering ${w}×${h} @ ${fps} fps…`;
    }
    exportAbort = new AbortController();
    const t0 = performance.now();
    let shownAt = -Infinity;
    lastDiag = null;
    const test = { route: testRoute(), size: testSize() };
    const resume = await parkVideo();
    const awake = await keepAwake();
    try {
      if (planDirty) recompute();
      const { held, segs: expSegs } = exportParts(fps);
      const baseLook = resolveLook(state.look);
      // our own copy of just the part of the clip this export reads, so the phone taking back access to the file
      // mid-export can't stop it (reads outside the copy, and reads if the copy vanishes, go to the clip itself)
      const need = bytesNeeded(state.clip, held[0].start, held[held.length - 1].end);   // (replays only show what's in there already)
      $('exportMsg').textContent = 'Getting the clip ready…';
      const src = await copyRange(state.clip.file, need.start, need.end, p => { $('exportMsg').textContent = `Getting the clip ready… ${p}%`; });
      const clipX = src === state.clip.file ? state.clip : { ...state.clip, file: src, original: state.clip.file };
      if (window.__macrocutTest && window.__macrocutTest.afterCopy) await window.__macrocutTest.afterCopy(src);   // tests: lose files here
      const placed = fitted(state.plan.M);
      const plan = {
        segments: expSegs, speed: state.speed, fps, outW: w, outH: h, maxBitrate: dest.maxBitrate,
        M: placed.M, bars: placed.bars, look: t => { const L = lookAt(held, baseLook, t); return lookOff(t) ? L : withSpot(L, t); }, audio: state.exp.audio, sound, interp: state.smoothSlow, denoise: !!state.exp.clean,
        focus, C: focus && state.analysis ? state.analysis.C : null,
        deband: debandFn(), black: !!(state.analysis && state.stab.on && darkMode()), joins: joinsFor(fps, w, h),
        bitrateMode: test.size === 'variable' ? 'variable' : (dest.bitrateMode || 'constant'),
        codec: await codecFor(k, w, h, fps),
      };
      if (test.route === 'auto') {
        const pick = await pickRoute(clipX, plan, w, h, exportAbort.signal, m => { $('exportMsg').textContent = m; });
        if (!pick) { setExportUI('options'); exportAbort = null; awake(); await resume(); return null; }
        plan.route = pick.route; test.routeUsed = pick.route; test.race = pick.race;
      } else plan.route = test.route;
      $('exportMsg').textContent = `Rendering ${w}×${h} @ ${fps} fps…`;
      const res = await exportClip(clipX, plan, {
        signal: exportAbort.signal,
        onProgress: p => {
          // the page redraws at most once a second: Chrome's encoder slows down while a page keeps redrawing
          const now = performance.now();
          if (now - shownAt < 1000 && p < 1) return;
          shownAt = now;
          if (opt.onProgress) opt.onProgress(p);
          const el = (now - t0) / 1000, left = p > 0.03 ? el * (1 - p) / p : null;
          $('exportBar').style.width = `${Math.round(p * 100)}%`;
          $('exportMsg').textContent = `Rendering ${w}×${h} @ ${fps} fps… ${Math.round(p * 100)}%${left != null ? ` · about ${left < 90 ? `${Math.max(5, Math.round(left / 5) * 5)} s` : `${Math.round(left / 60)} min`} left` : ''}. It saves itself and buzzes when done.`;
        },
      });
      if (!res) { setExportUI('options'); exportAbort = null; awake(); await resume(); return null; }
      const d = new Date(), p2 = n => String(n).padStart(2, '0');
      const name = `MacroCut_${stem()}_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${dest.tag ? `_${dest.tag}` : ''}.mp4`;
      exportResult = { blob: res.blob, name };
      if (!opt.part) keepLast(res.blob, name);   // (a part of a joined video isn't a video of its own)
      const savedIn = opt.save ? await opt.save(res.blob, name) : (download(res.blob, name), 'downloads');   // save straight away: no extra tap needed
      const secs = (performance.now() - t0) / 1000, C = res.timing && res.timing.clock;
      let where = '';
      if (C && C.total > 3000) {
        // where the time went, in words: the three biggest shares (every moment of the export is in exactly one)
        const pct = v => Math.round(100 * v / C.total);
        const parts = Object.entries(C.ms).filter(([, v]) => pct(v) >= 5).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${BUCKET_WORDS[k] || k} ${pct(v)}%`);
        where = ` Speed: ${(res.frames / (C.total / 1000)).toFixed(1)} frames a second, ${res.hardware ? 'hardware' : 'software'} encoder${parts.length ? `; time went on ${parts.join(', ')}` : ''}.`;
      }
      lastDiag = speedReport(res, { w, h, fps, secs, test, made: k });
      $('exportMsg').innerHTML = `<b>✓ Saved to your phone's Downloads</b> as ${name}. Done in ${secs < 90 ? `${secs.toFixed(0)} s` : `${(secs / 60).toFixed(1)} min`}: ${(res.blob.size / 1e6).toFixed(1)} MB, ${res.frames} frames, ${res.codec.startsWith('avc') ? 'H.264' : res.codec.startsWith('hvc') ? 'HEVC' : 'VP9'}${res.hasAudio ? (res.soundCleaned ? ` + cleaned sound (${res.soundCodec === 'opus' ? 'Opus' : 'AAC'})` : ' + audio') + (res.slowSilent ? ` (${silentBits() || 'slowed parts'} silent)` : '') : ''}${res.interpolated ? `, ${res.interpolated} in-between frames created` : ''}${res.cleaned ? ', extra clean' : ''}${res.focus ? `, focus ${res.focus.mode === 'full' ? 'sharp from the start' : 'build-up'}` : ''}.${res.soundNote ? ` Note: ${res.soundNote}.` : ''}${res.codecFallback ? ' HEVC didn\'t work on this phone, so this one is H.264, and HEVC is switched off.' : ''}${res.shortBy ? ` The phone stopped reading the clip near the end, so it finishes ${res.shortBy < 1 ? 'a moment' : `${res.shortBy.toFixed(1)} s`} early.` : ''}${res.rebuilt && (res.rebuilt.decoder || res.rebuilt.encoder) ? ' The phone took the video hardware back partway (MacroCut was probably off screen); it picked up where it left off.' : ''} If it isn't in Downloads, tap Save again; it also stays under Export until your next video.${where}`;
      if (res.codecFallback) { testSet('macrocut.hevcBroken', chromeMajor()); state.exp.hevc = false; persist(); }
      madeLast = k;
      setExportUI('done');
      if (!opt.batch) finishedAlert(true, `${name} is saved to Downloads.`);
      exportAbort = null; awake();
      await resume();
      return { ok: true, name, blob: res.blob, secs, savedIn };
    } catch (e) {
      console.error(e);
      const away = wasHidden || !!(e && e.gpuLost), lost = e && (e.name === 'NotReadableError' || e.name === 'NotFoundError' || /could not be read|could not be found/i.test(e.message || ''));
      $('exportMsg').textContent = lost
        ? 'MacroCut lost access to the video file (the phone took back its permission). Tap Close, tap 📂 and open the same clip again (your edit comes back), then Render again.'
        : away
        ? `Export stopped while MacroCut was off screen: ${e && e.gpuLost ? 'the phone reset the graphics chip' : `the phone took the video hardware back (${e.message || e})`}. Tap Close, then Render again and keep MacroCut on screen; the phone can lie face-down, the screen stays on by itself.`
        : 'Export failed: ' + (e.message || e);
      lastDiag = speedReport(null, { w, h, fps, secs: (performance.now() - t0) / 1000, test, made: k, error: String((e && (e.name + ': ' + e.message)) || e) });
      setExportUI('error');
      if (!opt.batch) finishedAlert(false, away ? 'Stopped while MacroCut was in the background. Open it and tap Render again.' : 'Export failed.');
      exportAbort = null; awake();
      await resume();
      return { ok: false, error: lost ? 'lost access to the file' : away ? 'stopped while MacroCut was off screen' : (e && e.message) || String(e) };
    }
  }
  $('exportSheet').addEventListener('click', e => { if (e.target === $('exportSheet') && !exportAbort) $('exportSheet').classList.remove('open'); });
  $('btnSave').onclick = () => exportResult && download(exportResult.blob, exportResult.name);
  // Auto (normal) forgets the remembered races, so the next export races again
  document.querySelectorAll('#routeGroup .pill-btn').forEach(b => b.onclick = () => {
    const r = b.dataset.route; testSet('macrocut.out', r === 'canvas' || r === 'gpu' ? r : null);
    if (r === 'auto') { forgetRoutePicks(); toast('The next export works out the faster route again', 2500); }
    renderExportOptions();
  });
  document.querySelectorAll('#sizeGroup .pill-btn').forEach(b => b.onclick = () => { testSet('macrocut.brmode', b.dataset.size === 'variable' ? 'variable' : null); renderExportOptions(); });
  {
    let hold = null;
    const title = $('exportTitle'), stop = () => { clearTimeout(hold); hold = null; };
    title.addEventListener('pointerdown', () => { stop(); hold = setTimeout(() => { hold = null; testShown = !testShown; renderTestSettings(); if (navigator.vibrate) navigator.vibrate(15); }, 700); });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) title.addEventListener(ev, stop);
    title.addEventListener('contextmenu', e => e.preventDefault());
  }
  $('btnDiag').onclick = async () => {
    if (!lastDiag) return;
    const text = JSON.stringify(await lastDiag);
    try { await navigator.clipboard.writeText(text); toast('Speed report copied: paste it to Claude', 2500); }
    catch (e) {   // no clipboard: show it to copy by hand
      let ta = $('diagText');
      if (!ta) { ta = Object.assign(document.createElement('textarea'), { id: 'diagText', readOnly: true }); ta.style.cssText = 'width:100%;height:90px;font-size:11px'; $('btnDiag').after(ta); }
      ta.value = text; ta.focus(); ta.select(); toast('Copy the text in the box', 3000);
    }
  };
  $('btnShare').onclick = () => exportResult && shareVideo(exportResult.blob, exportResult.name);
}
