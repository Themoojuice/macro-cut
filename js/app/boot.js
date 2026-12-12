// MacroCut: Start-up: restore what was open, hooks for tests.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { lookAtTime, recompute, state, toast, video } from './base.js';
import { loadFile, seek } from './clip.js';
import { setSpeed, setStabOn, syncControls, updateReticle, updateSpeedInfo } from './controls.js';
import { player, snd, soundKey } from './sound.js';

export function initBoot() {
  // ───────────── boot ─────────────
  syncControls();
  updateSpeedInfo();
  if (!('VideoDecoder' in window)) toast('This browser lacks WebCodecs. Use Chrome on Android/desktop.', 8000);
  window.addEventListener('resize', () => updateReticle());
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  // for tests and debugging
  window.__macrocut = { state, loadFile, recompute, setStabOn, setSpeed, seek, video, lookNow: () => lookAtTime(state.mediaTime),
    sound: () => ({ status: snd.status, info: snd.info, ready: snd.readyKey === soundKey(), playing: !!player.src, ctx: player.ctx && player.ctx.state, heard: player.heardAt(), vt: video.currentTime, lat: player.latency(), videoMuted: video.muted }) };
}
