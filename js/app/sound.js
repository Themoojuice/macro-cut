// MacroCut: Sound clean-up controls and the cleaned-sound preview player.
// Part of the app split out of js/app.js; js/app.js runs every part's init() in order.
import { SOUND_DEFAULTS } from '../sound.js';
import { SoundCleaner, CleanPlayer } from '../soundctl.js';
import { $, fmt, persist, silentBits, state, toast, video } from './base.js';
import { parked, pause, reviving } from './clip.js';
import { pills } from './controls.js';

// ───────────── sound clean-up ─────────────
// Settings live in state.sound (saved with the edit, undoable). The clip's sound is read once on a background
// thread; each settings change re-runs the clean-up there (latest wins). The preview then plays the cleaned sound
// in step with the picture, and the export encodes it in place of the original.
const cleaner = new SoundCleaner(), player = new CleanPlayer();
const snd = { status: 'idle', readyKey: null, info: null, p: 0, err: null, run: null, timer: null };
function soundOpts() {
  const S = state.sound;
  return { voice: !!S.voice, hiss: S.hiss, bangs: S.bangs === 'teach' ? 'off' : S.bangs, teachAt: S.bangs === 'teach' ? S.teachAt : null };
}
const soundKey = () => JSON.stringify(soundOpts());
function resetSoundFor(clip) {
  cleaner.reset(); player.setSound(null);
  clearTimeout(snd.timer); Object.assign(snd, { status: 'idle', readyKey: null, info: null, p: 0, err: null, run: null });
  state.sound = { ...SOUND_DEFAULTS, ...state.soundPrefs, on: false, teachAt: null };
  if (!clip || !clip.audio) state.sound.on = false;
}
// The video plays its own sound only when the cleaned one isn't playing instead.
function syncSound() {
  const rate1 = Math.abs(video.playbackRate - 1) < 1e-3;
  const useClean = !!(state.clip && state.sound.on && player.ready && !state.compare && rate1 && !state.replaying);
  video.muted = state.muted || useClean || !!state.replaying;   // a replay is silent, as in the export
  player.sync(useClean && state.playing && !state.muted && !reviving && !parked && !video.paused && video.readyState >= 3, video.currentTime);
}
function refreshSound(now) {
  clearTimeout(snd.timer);
  if (!state.clip || !state.clip.audio || !state.sound.on) { renderSound(); syncSound(); return; }
  if (snd.readyKey === soundKey() && snd.status === 'ready') { renderSound(); syncSound(); return; }
  snd.timer = setTimeout(runSound, now ? 0 : 250);   // a burst of taps runs once
}
function runSound() {
  const clip = state.clip, key = soundKey(), opts = soundOpts();
  const job = (async () => {
    try {
      if (cleaner.clip !== clip || !cleaner.loading) { snd.status = 'reading'; snd.p = 0; renderSound(); }
      await cleaner.prepare(clip, p => { if (snd.status === 'reading') { snd.p = 0.35 * p; renderSound(); } });
      if (state.clip !== clip) return;
      snd.status = 'cleaning'; snd.p = 0.35; renderSound();
      const r = await cleaner.run(opts, p => { if (snd.status === 'cleaning') { snd.p = 0.35 + 0.65 * p; renderSound(); } });
      if (r.stale || state.clip !== clip) return;
      player.setSound(r.out, r.sr);
      Object.assign(snd, { status: 'ready', readyKey: key, info: r.info, err: null });
    } catch (e) {
      console.error('sound clean-up', e);
      if (state.clip === clip) Object.assign(snd, { status: 'error', err: e.message || String(e) });
    }
    if (state.clip === clip) { renderSound(); syncSound(); }
  })();
  snd.run = job;
  return job;
}
// Export waits for the clean-up of the current settings; returns the cleaned sound or null.
async function cleanedForExport(onWait) {
  if (!state.clip || !state.clip.audio || !state.sound.on) return null;
  const key = soundKey();
  for (let i = 0; i < 3 && !(snd.status === 'ready' && snd.readyKey === key); i++) {
    onWait(); clearTimeout(snd.timer);
    await (snd.status === 'reading' || snd.status === 'cleaning' ? snd.run : runSound());
    if (snd.status === 'error') return null;
  }
  return snd.status === 'ready' && snd.readyKey === key ? { chans: player.channels(), sr: player.buf.sampleRate } : null;
}
function soundChanged() {
  const S = state.sound;
  state.soundPrefs = { voice: S.voice, hiss: S.hiss, bangs: S.bangs === 'teach' ? 'auto' : S.bangs };
  persist(); renderSound(); refreshSound();
}
function soundStatusText() {
  const S = state.sound, I = snd.info, c = state.clip;
  if (!c) return '';
  if (!c.audio) return 'This clip has no sound.';
  if (!S.on) return '';
  if (snd.status === 'reading') return `Reading the clip's sound… ${Math.round(snd.p * 100)}%`;
  if (snd.status === 'cleaning') return `Cleaning up… ${Math.round(snd.p * 100)}%${snd.readyKey ? ' (playing the previous version meanwhile)' : ''}`;
  if (snd.status === 'error') return `Couldn't clean up the sound: ${snd.err}. The original sound is kept.`;
  if (!I) return '';
  const lines = [];
  if (I.mic && I.mic.use !== 'both') lines.push(`🎙 Using the ${I.mic.use} mic only: the other one just hears hiss (often a lens clip covers it).`);
  const B = I.bangs || {};
  if (S.bangs === 'teach') {
    lines.push(B.teach && B.teach.found >= 3 ? `🔨 Took out ${B.removed} bangs like the one at ${fmt(B.teach.seedT)}.`
      : B.teach && B.teach.found ? `🔨 Found only ${B.teach.found} hit${B.teach.found > 1 ? 's' : ''} like that one, too few to learn from. Pause just after a clear bang and try again.`
      : '🔨 No bang just before that spot. Play, pause right after you hear one, and tap 👆 again.');
  } else if (S.bangs === 'auto') {
    lines.push(B.removed ? `🔨 Found and took out ${B.removed} bangs or knocks.` : '🔨 No repeating bangs found. If you hear some, pause just after one and tap 👆.');
  }
  if (S.hiss !== 'off') lines.push(`🌫 Steady hiss and hum turned ${S.hiss === 'high' ? 'well' : 'a little'} down.`);
  if (I.level) lines.push(`🗣 Voice evened out and brought ${I.level.gainDb >= 0 ? 'up' : 'down'} to a standard loudness (${I.level.inLUFS} → ${I.level.outLUFS} LUFS).`);
  if (silentBits()) lines.push(`Note: ${silentBits()} are silent in the export; the rest keeps its (cleaned) sound.`);
  return lines.join('<br>');
}
function renderSound() {
  const S = state.sound, c = state.clip, has = !!(c && c.audio);
  $('soundOn').checked = !!S.on; $('soundOn').disabled = !has;
  pills('bangsGroup', 'bangs', S.bangs); pills('hissGroup', 'hiss', S.hiss);
  $('bangsTeachPill').style.display = S.teachAt != null ? '' : 'none';
  if (S.teachAt != null) $('bangsTeachPill').textContent = `Like the one at ${fmt(S.teachAt)}`;
  $('soundVoice').checked = !!S.voice;
  for (const id of ['btnTeach', 'soundVoice']) $(id).disabled = !has;
  document.querySelectorAll('#bangsGroup .pill-btn, #hissGroup .pill-btn').forEach(b => { b.disabled = !has; });
  const busy = snd.status === 'reading' || snd.status === 'cleaning';
  $('soundSub').textContent = !has ? 'No sound in this clip' : !S.on ? 'Off' : busy ? 'Working…' : snd.status === 'error' ? 'Original kept' : state.compare ? 'On · hearing the original (❖)' : 'On';
  $('soundStatus').innerHTML = soundStatusText();
}

const pick = () => { $('fileInput').value = ''; $('fileInput').click(); };

export function initSound() {
  $('soundOn').onchange = e => { player.unlock(); state.sound.on = e.target.checked; soundChanged(); };
  document.querySelectorAll('#bangsGroup .pill-btn').forEach(b => b.onclick = () => { player.unlock(); state.sound.bangs = b.dataset.bangs; state.sound.on = true; soundChanged(); });
  document.querySelectorAll('#hissGroup .pill-btn').forEach(b => b.onclick = () => { player.unlock(); state.sound.hiss = b.dataset.hiss; state.sound.on = true; soundChanged(); });
  $('soundVoice').onchange = e => { player.unlock(); state.sound.voice = e.target.checked; soundChanged(); };
  $('btnTeach').onclick = () => {
    if (!state.clip || !state.clip.audio) return;
    player.unlock(); pause();
    state.sound.teachAt = +video.currentTime.toFixed(2); state.sound.bangs = 'teach'; state.sound.on = true;
    soundChanged();
    toast(`Learning the bang just before ${fmt(state.sound.teachAt)}…`, 1800);
  };
  $('btnOpen').onclick = pick;   $('btnOpen2').onclick = pick;
  // $('fileInput').onchange: set in batch.js (one clip opens it, several start a batch)
}

export { cleanedForExport, player, refreshSound, renderSound, resetSoundFor, snd, soundKey, syncSound };
