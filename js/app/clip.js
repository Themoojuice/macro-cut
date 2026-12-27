// MacroCut: Opening a clip, the preview video (watchdog, seeking, waking the screen) and playback.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { openClip, decodeRange, withTimeout } from '../media.js';
import { Renderer } from '../gpu.js';
import { defaultLook } from '../look.js';
import { frameInfo } from '../engine.js';
import { clipKey, loadFinding, loadProject, dropClipCopies } from '../store.js';
import { $, EVEN_OFF, SPOT_OFF, LEVELS, LOST_ACCESS, activeFreezes, applyPreviewRate, currentIndex, darkMode, replayPlan, debandAt, draw, fmt, hideToast, lostAccess, markPlanDirty, previewDims, recompute, renderer, requestDraw, setRenderer, shiftAt, state, toast, video, view } from './base.js';
import { clearHeatmap, drawHeatmap, renderSegments, updatePlayhead } from './timeline.js';
import { syncControls, updateSpeedInfo } from './controls.js';
import { player, refreshSound, renderSound, resetSoundFor, syncSound } from './sound.js';
import { clearUndo } from './stills.js';
import { applyProject, flushSave, resetHistory } from './history.js';

// ───────────── loading ─────────────
// Steps run one at a time, each with a time limit, so a stuck step reports itself instead of hanging.
// The hardware decoder is never asked to serve the analysis decoder and the preview at the same time.
let videoURL = null;
function waitVideo(event, ms) {
  return new Promise((res, rej) => {
    const ok = () => { clean(); res(); }, bad = () => { clean(); rej(new Error('The browser could not play this file' + (video.error ? ` (code ${video.error.code})` : ''))); };
    const t = setTimeout(() => { clean(); rej(new Error('timeout')); }, ms);
    const clean = () => { clearTimeout(t); video.removeEventListener(event, ok); video.removeEventListener('error', bad); };
    video.addEventListener(event, ok, { once: true }); video.addEventListener('error', bad, { once: true });
  });
}
// Opens a clip. Resolves { ok: true }, or { ok: false, error, lost } (it has already told the user why).
async function loadFile(file) {
  if (!file) return { ok: false, error: 'no file' };
  await flushSave();   // the clip being left keeps its last change
  if (state.analysing) state.analysing.abort();
  let stepName = 'reading the file';
  const step = (name, msg) => { stepName = name; toast(msg); };
  try {
    $('emptyState').style.display = 'none';
    pause();
    state.previewInfo = null; state.clip = null; state.plan = state.planRaw = null; state.analysis = null;
    video.removeAttribute('src'); video.load();
    const original = file;
    // read the clip where it is (no copy on opening: a 4-min 4K clip is ~4.4 GB); an export copies just the part
    // it needs. Free the space of any earlier working copy (older versions copied whole clips).
    dropClipCopies().catch(() => {});
    const clip = await openClip(file, msg => toast(msg));
    state.analysis = null; state.stab.roi = null; state.stab.on = false; state.stab.dark = null; state.deband = { on: null, strength: 1 }; state.even = { ...EVEN_OFF }; state.spot = { ...SPOT_OFF }; state.tracks = new Map(); state.savedFinding = null; state.mids = null; state.showSpot = 0; state.showOn = false; state.lostSpot = false; state.joins = false;
    state.segments = [{ start: 0, end: clip.duration }]; state.sel = 0; state.freezes = []; state.replays = []; dropReplay(); clearUndo();
    state.look = defaultLook();   // every new clip starts at Natural with all sliders at 0
    resetSoundFor(clip);
    $('shotsGrid').innerHTML = ''; $('btnShotsSaveAll').style.display = 'none';
    state.frame = { aspect: 'native', rot: 0, quarter: 0, zoom: 1, panX: 0, panY: 0 };
    // 1. reference thumbnail from the decoder (only needed for rotated or HDR clips), before <video> exists
    let probe = null;
    if (clip.rotation || clip.hdr) {
      step('checking colour', clip.hdr ? 'HDR clip: checking colour…' : 'Checking orientation…');
      try { probe = await withTimeout(referenceThumb(clip), 12000, 'colour check'); }
      catch (e) { console.warn('reference thumb failed', e); }
    }
    // 2. preview
    step('loading the preview', 'Loading preview…');
    if (videoURL) URL.revokeObjectURL(videoURL);
    videoURL = URL.createObjectURL(file);
    video.muted = true; video.src = videoURL;
    try { await waitVideo('loadeddata', 20000); }
    catch (e) { throw new Error(e.message === 'timeout' ? `This browser didn't start the preview for this ${clip.codec.split('.')[0]} video within 20 s.` : e.message); }
    video.currentTime = 0;
    await waitVideo('seeked', 3000).catch(() => {});
    // 3. match the preview's colour/orientation handling to the decoder's
    step('matching colour', 'Matching preview colour…');
    state.previewInfo = probe ? matchPreview(clip, probe) : defaultPreview(clip);
    state.clip = clip; syncSound();
    state.key = clipKey(original);
    let restored = null;
    try { restored = await withTimeout(loadProject(state.key), 4000, 'saved edit'); if (restored && restored.spot && restored.spot.tr) restored.found = await withTimeout(loadFinding(state.key), 4000, 'spider').catch(() => null); } catch (e) { console.warn('no saved edit', e); }
    if (restored) { try { applyProject(restored); } catch (e) { console.warn('saved edit unreadable', e); restored = null; } }
    $('metaBadge').textContent = `${clip.dispW}×${clip.dispH} · ${Math.round(clip.fps)}fps${clip.hdr ? ' · HDR' : ''}`;
    $('durTime').textContent = fmt(clip.duration);
    for (const id of ['btnPlay', 'btnPrev', 'btnNext', 'btnExport', 'btnStill', 'btnSplitView']) $(id).disabled = false;
    clearHeatmap(); recompute(); renderSegments(); syncControls(); updateSpeedInfo();
    uploadVideo(); draw(); resetHistory(); renderSound(); refreshSound();
    if (state.analysis) drawHeatmap();
    hideToast();
    if (restored) toast(`Welcome back: your edit from ${new Date(restored.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} is restored. ${state.lostSpot ? 'The light on the spider needs finding again, though: Look → 🕷 Light the spider.' : '(Trim → Start this clip over to reset.)'}`, 5000);
    else toast(clip.hdr ? 'Loaded. HDR colour is converted automatically.' : 'Loaded', 2500);
    $('saveState').textContent = restored ? '✓ Restored from this phone. Changes keep saving automatically.' : 'Your edits save automatically on this phone. Open the same clip again to carry on.';
    return { ok: true };
  } catch (e) {
    console.error(e);
    const hevc = state.clip === null && /hevc|hvc|hev1/i.test(e.message + (file.type || ''));
    toast(`Couldn't open this clip (while ${stepName}): ${e.message || e}` + (hevc ? ' Tip: in Camera settings turn off "High efficiency video" and "HDR video".' : ''), 9000);
    if (!state.clip) $('emptyState').style.display = '';
    return { ok: false, error: `${e.message || e} (while ${stepName})`, lost: lostAccess(e) };
  }
}

function defaultPreview(clip) {
  return { texW: clip.dispW, texH: clip.dispH, dispW: clip.dispW, dispH: clip.dispH, rot: 0, hdr: 0 };
}
function thumbRenderer(clip) {
  const tw = 64, th = Math.max(8, Math.round(64 * clip.dispH / clip.dispW));
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(tw, th) : Object.assign(document.createElement('canvas'), { width: tw, height: th });
  const R = new Renderer(cv); R.setSize(tw, th); return R;
}
// First frame through the decoder, rendered the way analysis/export will see it.
async function referenceThumb(clip) {
  const R = thumbRenderer(clip);
  try {
    let ref = null;
    await decodeRange(clip, { fromUs: 0, toUs: 0, stallMs: 8000, rebuilds: 0, onFrame: f => { if (!ref) { R.upload(f, frameInfo(clip, f)); ref = R.thumb().slice(); } f.close(); } });
    return ref;
  } finally { R.dispose(); }
}
// Browsers differ on whether <video> textures arrive rotated and whether HDR is colour-managed on upload:
// try each interpretation of the preview frame and keep the one that matches the decoder's.
function matchPreview(clip, ref) {
  const base = defaultPreview(clip), cands = [base];
  if (clip.rotation) cands.push({ texW: clip.codedW, texH: clip.codedH, dispW: clip.dispW, dispH: clip.dispH, rot: clip.rotation / 90, hdr: 0 });
  if (clip.hdr) for (const c of cands.slice()) cands.push({ ...c, hdr: clip.hdr === 'hlg' ? 1 : 2 });
  const R = thumbRenderer(clip);
  try {
    let best = base, bestD = Infinity;
    for (const c of cands) {
      R.upload(video, c); const t = R.thumb();
      let d = 0; for (let i = 0; i < t.length; i += 4) d += Math.abs(t[i] - ref[i]) + Math.abs(t[i + 1] - ref[i + 1]) + Math.abs(t[i + 2] - ref[i + 2]);
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
  } catch (e) { console.warn('preview match failed', e); return base; }
  finally { R.dispose(); }
}

// Keep the screen on during long jobs: a sleeping phone pauses the page and can kill an export.
let wakeLock = null, wakeWanted = 0;
async function acquireWake() { try { if (navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (e) { /* not allowed */ } }
async function keepAwake() {
  wakeWanted++; await acquireWake();
  return () => { wakeWanted = Math.max(0, wakeWanted - 1); if (!wakeWanted && wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } };
}

// Free the preview's hardware decoder while analysis/export decode the file, then bring it back.
// the split line sits over the picture at state.split of its width
function layoutSplit() {
  const line = $('splitLine'), r = view.getBoundingClientRect(), vp = $('viewport').getBoundingClientRect();
  if (state.split == null || !r.width) { line.style.display = 'none'; return; }
  line.style.display = state.compare ? 'none' : '';
  line.style.left = `${r.left - vp.left + state.split * r.width}px`;
  line.style.top = `${r.top - vp.top}px`; line.style.height = `${r.height}px`;
}
let parked = 0;
async function parkVideo() {
  const t = state.mediaTime;
  parked++; pause(); video.removeAttribute('src'); video.load();
  return async () => {
    video.src = videoURL;
    try { await waitVideo('loadeddata', 15000); video.currentTime = t; await waitVideo('seeked', 3000).catch(() => {}); }
    catch (e) {
      // usually the phone took back access to the clip: say how to get it back
      const gone = video.error && video.error.code === 4 || /NotReadable|NotFound|could not/i.test(String(e && (e.name + e.message)));
      toast(gone ? LOST_ACCESS : 'Preview reload failed: ' + e.message, 6000);
    }
    finally { parked = Math.max(0, parked - 1); }
  };
}

// Phones reclaim the hardware video decoder (app switch, memory pressure, many tabs). The <video> then sits on
// "waiting" forever. Detect that and reattach the file at the same spot, then carry on as if nothing happened.
let reviving = null;
function reviveVideo(why) {
  if (reviving || parked || !state.clip || !videoURL) return reviving;
  const t = state.mediaTime, wasPlaying = state.playing;
  hold = null; playedTo = -1;   // a freeze being held when the player died is let go
  console.warn('reviving preview:', why);
  toast('Video stalled, restarting the preview…', 2500);
  reviving = (async () => {
    try {
      video.pause(); video.removeAttribute('src'); video.load();
      video.src = videoURL; syncSound();
      await waitVideo('loadeddata', 15000);
      video.currentTime = t; await waitVideo('seeked', 4000).catch(() => {});
      showFrame(video.currentTime);
      if (wasPlaying && state.playing) { applyPreviewRate(); await video.play(); }
      hideToast(); return true;
    } catch (e) {
      if (e.name === 'AbortError') return true;
      pause();
      toast('The phone\'s video player stopped responding. Close other tabs that play video, or reload MacroCut; your edit is saved.', 8000);
      return false;
    } finally { reviving = null; playProgress.at = performance.now(); }
  })();
  return reviving;
}
const playProgress = { t: -1, at: 0, revives: 0 };
function watchPlayback() {
  if (!state.playing || reviving || parked) return;
  if (hold || (state.replaying && state.replaying.until)) { playProgress.at = performance.now(); return; }   // stopped on purpose on a freeze (or the beat before a replay), not stalled
  const now = performance.now(), t = video.currentTime;
  if (Math.abs(t - playProgress.t) > 1e-4) { playProgress.t = t; playProgress.at = now; return; }
  if (now - playProgress.at > 3000 && document.visibilityState === 'visible') {
    if (playProgress.revives >= 2) { pause(); toast('The phone\'s video player stopped responding. Close other tabs that play video, or reload MacroCut; your edit is saved.', 8000); return; }
    playProgress.revives++; reviveVideo('no progress for 3 s');
  }
}

function uploadVideo() {
  if (!state.clip || !state.previewInfo || video.readyState < 2) return;
  const [, ph] = renderer.size.length ? renderer.size : previewDims();
  const i = currentIndex(), m = state.plan ? state.plan.M.subarray(4 * i, 4 * i + 4) : [1, 0, 0, 0];
  const scale = Math.hypot(m[0], m[1]) * state.previewInfo.dispH / ph;
  // flicker stripes and uneven brightness come out of the preview too (not in ❖ Original, which shows the clip as filmed)
  state.evenUp = { i, shift: state.compare ? 0 : shiftAt(i) };   // what this frame was levelled by (base.js draw)
  renderer.upload(video, state.previewInfo, scale > 1.25, state.compare ? null : debandAt(i, state.previewInfo));
}

// frame callbacks (preview). Re-arm first and never let an exception break the chain.
const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
let lastFrameAt = 0;
function showFrame(t) {
  state.mediaTime = t; lastFrameAt = performance.now();
  try { uploadVideo(); draw(); updatePlayhead(); if (state.playing) checkSegmentBounds(); }
  catch (e) { console.error('preview frame failed', e); }
}
function onVideoFrame(now, meta) {
  video.requestVideoFrameCallback(onVideoFrame);
  showFrame(meta.mediaTime);
  if (state.playing) checkFreeze(meta.mediaTime);   // the freeze's own frame just came up: stop right on it
}

// ── freeze frames in the preview: playing across one stops on its frame for its length, then carries on ──
// playedTo: how far playing has got since the last play/seek. Only ever moves forward, so the frame callback and the
// animation tick (two clocks, a frame apart) can't set the same freeze off twice.
let hold = null, playedTo = -1;
function checkFreeze(t) {
  if (!state.playing || reviving || parked || !state.clip || state.replaying) return;
  if (hold) {
    if (performance.now() < hold.until) return;
    playedTo = hold.t + 0.002; hold = null;
    playProgress.at = performance.now();
    video.play().catch(() => {});
    return;
  }
  if (playedTo < 0) { playedTo = t; return; }
  const from = playedTo; playedTo = Math.max(playedTo, t);
  const f = activeFreezes().find(x => x.t > from - 1e-4 && x.t <= t + 1e-4);
  if (!f) return;
  video.pause();
  const dt = 1 / (state.clip.fps || 30);
  if (video.currentTime < f.t - 1e-4 || video.currentTime >= f.t + 0.9 * dt) video.currentTime = f.t + 0.0005;   // went a frame past: back
  hold = { t: f.t, until: performance.now() + f.secs * 1000 };
  playedTo = f.t + 0.002;
  toast(`❄ Freeze: ${+f.secs.toFixed(1)} s`, f.secs * 1000);
}
// ── slow-motion replays in the preview: once the clip gets to where one comes in, go back and play the moment again
// slowly, then carry on from there ── ranTo: how far normal playing has got, like playedTo. True while a replay is on.
let ranTo = -1;
function dropReplay() {
  ranTo = -1;
  if (!state.replaying) return;
  const waiting = state.replaying.until;
  state.replaying = null; applyPreviewRate(); syncSound();
  if (waiting && state.playing) video.play().catch(() => {});
}
function checkReplay() {
  if (!state.playing || reviving || parked || !state.clip || hold) return false;
  const t = video.currentTime, dt = 1 / (state.clip.fps || 30), on = state.replaying;
  if (on && on.until) {   // the beat before it, on the last frame
    if (performance.now() < on.until) return true;
    on.until = 0; startReplay(on); return true;
  }
  if (on) {
    if (video.seeking || t < on.end - 0.3 * dt) return true;
    state.replaying = null; ranTo = on.at;
    // straight into another one that comes in at the same place, or on with the clip, or that was the end
    const more = replayPlan().find(p => Math.abs(p.at - on.at) < 1e-4 && p.r.t > on.r.t + 1e-4);
    if (more) { state.replaying = more; startReplay(more); return true; }
    if (on.next == null) { applyPreviewRate(); pause(); seek(state.segments[0].start); return true; }
    playedTo = on.next - 0.001; video.currentTime = on.next + 0.0005; applyPreviewRate(); syncSound();
    if (video.paused) video.play().catch(() => {});
    return true;
  }
  if (ranTo < 0) ranTo = t - 1e-3;
  // (one at the end of a part comes in a moment early: past the end, the player has already moved on or stopped)
  const p = replayPlan().find(x => x.at > ranTo + 1e-4 && t >= x.at - (x.hold || x.next == null || x.next > x.at + 1e-4 ? 1.2 * dt : 1e-4) && t < x.at + 0.5);
  ranTo = Math.max(ranTo, t);
  if (!p) return false;
  if (p.hold) { video.pause(); state.replaying = { ...p, until: performance.now() + p.hold * 1000 }; syncSound(); }
  else { state.replaying = p; startReplay(p); }
  return true;
}
function startReplay(p) {
  playProgress.at = performance.now();
  video.currentTime = p.start + 0.0005; applyPreviewRate(); syncSound();
  if (video.paused) video.play().catch(() => {});
  toast('↺ Replay', 1800);
}
// Watchdog: if frame callbacks stall (decoder hiccup, background tab, older browsers) keep drawing anyway.
// Runs only while playing: an always-on animation loop keeps the page redrawing, which slows exports and drains
// the battery for nothing.
let watching = false;
function watchdog() {
  if (!state.playing) { watching = false; return; }
  if (state.clip && video.readyState >= 2 && (!hasRVFC || performance.now() - lastFrameAt > 250)) showFrame(video.currentTime);
  requestAnimationFrame(watchdog);
}
function startWatchdog() { if (!watching) { watching = true; requestAnimationFrame(watchdog); } }
let waitTimer = null;

function seek(t) {
  if (!state.clip) return;
  t = Math.max(0, Math.min(state.clip.duration - 1e-3, t));
  video.currentTime = t; state.mediaTime = t; updatePlayhead();
  playedTo = -1; dropReplay();
  if (hold) { hold = null; if (state.playing) video.play().catch(() => {}); }   // moved off a freeze while it was held
  clearTimeout(seekGuard);
  seekGuard = setTimeout(() => { if (!state.playing && !parked && video.seeking && state.clip) reviveVideo('seek never completed'); }, 4000);
}
let seekGuard = null;

// ───────────── playback ─────────────
function checkSegmentBounds() {
  if (checkReplay()) return;
  const t = video.currentTime, segs = state.segments;
  if (segs.some(s => t >= s.start - 0.02 && t < s.end)) return;
  const next = segs.find(s => s.start > t);
  if (next) video.currentTime = next.start;
  else { pause(); seek(segs[0].start); }
}
function play() {
  if (!state.clip) return;
  player.unlock();
  const t = video.currentTime;
  if (!state.segments.some(s => t >= s.start && t < s.end - 0.05)) { dropReplay(); video.currentTime = state.segments[0].start; }
  applyPreviewRate();
  ranTo = video.currentTime - 0.001;
  hold = null; playedTo = video.currentTime - 0.001;   // starting on a freeze's frame holds it first
  Object.assign(playProgress, { t: -1, at: performance.now(), revives: 0 });
  // playing first: a revive started here must know the user pressed play, or it reattaches the clip and leaves it
  // paused until the 3 s watchdog notices (a dead play button after the phone took the decoder while paused)
  state.playing = true; $('btnPlay').textContent = '⏸';
  if (video.readyState < 2 || video.error) reviveVideo('not ready on play');
  else video.play().catch(e => {
    if (e.name === 'AbortError') return;   // play() cancelled by a pause/seek: harmless, not an error
    state.playing = false; $('btnPlay').textContent = '▶'; toast('Playback blocked: ' + e.message, 3000);
  });
  startWatchdog();
  const tickLoop = () => { if (!state.playing) return; if (!reviving) checkSegmentBounds(); applyPreviewRate(); checkFreeze(video.currentTime); watchPlayback(); syncSound(); requestAnimationFrame(tickLoop); };
  requestAnimationFrame(tickLoop);
}
function pause() { hold = null; video.pause(); state.playing = false; $('btnPlay').textContent = '▶'; syncSound(); }
function step(d) {
  pause();
  const i = Math.max(0, Math.min(state.clip.times.length - 1, currentIndex() + d));
  seek(state.clip.times[i] + 0.0005);
}
let cmp;   // set in initClip()
const setCompare = v => { state.compare = v; cmp.classList.toggle('held', v); updateStabChip(); uploadVideo(); draw(); syncSound(); };
// tap = toggle before/after, press-and-hold = peek at the original while held
let cmpDown = 0, cmpWas = false;
const cmpUp = () => {
  if (!cmpDown) return;
  const held = performance.now() - cmpDown > 350; cmpDown = 0;
  setCompare(held ? false : !cmpWas);
};
function updateStabChip() {
  const tag = $('compareTag');
  if (!state.clip) { tag.style.display = 'none'; return; }
  const stab = state.analysis && state.stab.on;
  tag.style.display = 'block';
  tag.className = 'compare-tag' + (state.compare ? '' : stab ? ' on' : '');
  tag.textContent = state.compare ? 'ORIGINAL' : stab ? `STABILISED · ${darkMode() && state.joins ? 'HELD STILL' : LEVELS[state.stab.level].label.toUpperCase()}${darkMode() ? ' · BLACK BACKGROUND' : ''}` : state.analysing ? 'MEASURING SHAKE…' : 'NOT STABILISED';
}

export function initClip() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakeWanted) { acquireWake(); toast('Still working. It buzzes when it\'s done', 3000); }
  });
  video.addEventListener('error', () => { if (state.clip && !parked && video.getAttribute('src')) reviveVideo('media error ' + (video.error && video.error.code)); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.clip && !parked && video.getAttribute('src') && (video.readyState < 2 || video.error)) reviveVideo('decoder lost while in background');
    playProgress.at = performance.now();
  });
  if (hasRVFC) video.requestVideoFrameCallback(onVideoFrame);
  video.addEventListener('seeked', () => { if (!state.playing) showFrame(video.currentTime); });
  video.addEventListener('waiting', () => { clearTimeout(waitTimer); waitTimer = setTimeout(() => { if (state.playing && video.readyState < 3) toast('Buffering…', 1200); }, 700); });
  video.addEventListener('playing', () => clearTimeout(waitTimer));

  // GPU context loss (phones do this under memory pressure): rebuild the preview renderer.
  view.addEventListener('webglcontextlost', e => { e.preventDefault(); toast('Graphics reset, recovering…', 1500); });
  view.addEventListener('webglcontextrestored', () => {
    try { setRenderer(new Renderer(view)); if (state.clip) { renderer.setSize(...previewDims()); markPlanDirty(); showFrame(video.currentTime); } }
    catch (e) { toast('Graphics failed to recover, reload the page: ' + e.message, 6000); }
  });
  $('btnPlay').onclick = () => (state.playing ? pause() : play());
  video.addEventListener('ended', () => { if (!state.replaying && !(state.playing && checkReplay())) pause(); });   // (a replay at the very end takes over)
  // −1 / +1: tap for one frame; hold to keep stepping (slowly at first)
  for (const [id, d] of [['btnPrev', -1], ['btnNext', 1]]) {
    const b = $(id); let rep = null;
    const stop = () => { clearTimeout(rep); rep = null; };
    b.addEventListener('pointerdown', e => {
      if (b.disabled || e.button > 0) return;
      e.preventDefault(); stop(); step(d);
      let n = 0; const again = () => { step(d); n++; rep = setTimeout(again, n < 6 ? 160 : 70); };
      rep = setTimeout(again, 450);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
    b.addEventListener('click', e => { if (e.detail === 0) step(d); });   // keyboard
  }

  $('btnMute').onclick = () => {
    state.muted = !state.muted; syncSound();
    $('btnMute').classList.toggle('muted', state.muted);
    $('muteIcon').textContent = state.muted ? '🔇' : '🔊'; $('muteLabel').textContent = state.muted ? 'Muted' : 'Audio';
  };
  // ◧ split: drag the line across the picture; left of it without the look, right of it with it
  $('btnSplitView').onclick = () => {
    state.split = state.split == null ? 0.5 : null;
    $('btnSplitView').classList.toggle('active', state.split != null);
    $('splitLine').style.display = state.split != null ? '' : 'none';
    requestDraw();
  };
  $('splitLine').addEventListener('pointerdown', ev => {
    ev.preventDefault(); ev.stopPropagation();
    const line = $('splitLine');
    try { line.setPointerCapture(ev.pointerId); } catch (e) { /* fine */ }
    const move = e => {
      const r = view.getBoundingClientRect();
      state.split = Math.max(0.02, Math.min(0.98, (e.clientX - r.left) / r.width));
      layoutSplit(); requestDraw();
    };
    const up = () => { line.removeEventListener('pointermove', move); line.removeEventListener('pointerup', up); line.removeEventListener('pointercancel', up); };
    line.addEventListener('pointermove', move); line.addEventListener('pointerup', up); line.addEventListener('pointercancel', up);
  });
  window.addEventListener('resize', () => { if (state.split != null) layoutSplit(); });
  cmp = $('btnCompare');
  cmp.addEventListener('pointerdown', e => { e.preventDefault(); cmpDown = performance.now(); cmpWas = state.compare; setCompare(true); });
  window.addEventListener('pointerup', cmpUp);
  window.addEventListener('pointercancel', cmpUp);
}

export { dropReplay, keepAwake, layoutSplit, loadFile, parkVideo, parked, pause, reviving, seek, updateStabChip, uploadVideo };
