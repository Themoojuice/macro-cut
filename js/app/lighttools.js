// MacroCut: Auto light and Even out brightness (Look tab, Light section). The maths is js/light.js and js/expo.js; the
// brightness measurement is part of the shake measurement (js/band.js exposureStep), the levelling itself js/app/base.js. Part of the app; the Light section of
// js/app/lookpanel.js makes room for the controls (#autoLightRow, #evenBox), js/app.js runs initLightTools().
import { decodeRange } from '../media.js';
import { Renderer } from '../gpu.js';
import { frameInfo } from '../engine.js';
import { frameAt } from '../core.js';
import { defaultLook, resolveLook } from '../look.js';
import { autoLight } from '../light.js';
import { $, LOST_ACCESS, activeSeg, spotAt, darkMode, currentIndex, debandAt, effEven, effLook, evenSwing, evenUsable, fmt, lostAccess, partMode, persist, planDirty, recompute, requestDraw, setEffEven, state, toast } from './base.js';
import { keepAwake, parkVideo, pause } from './clip.js';
import { analyse, onSync } from './controls.js';
import { beginEdit, lookChanged, setAdj } from './lookpanel.js';
import { syncSpot } from './spider.js';

const NAMES = { exposure: 'Exposure', contrast: 'Contrast', shadows: 'Brighten shadows', highlights: 'Calm bright areas', whites: 'Whites', blacks: 'Blacks' };
const SAMPLES = 7;
let busy = false;

// Which frames to judge: spread over the kept parts (or the part being edited), on key frames where one is close by
// (those decode on their own, so a 4K clip takes a moment, not seconds).
function sampleTimes(SAMPLES) {
  const c = state.clip, T = c.times, segs = partMode() ? [state.segments[activeSeg()]] : state.segments;
  const total = segs.reduce((x, s) => x + s.end - s.start, 0), keys = c.samples.filter(s => s.key).map(s => s.ts / 1e6), out = new Set();
  for (let j = 0; j < SAMPLES; j++) {
    let at = (j + 0.5) / SAMPLES * total, sg = segs[0];
    for (const s of segs) { sg = s; if (at < s.end - s.start) break; at -= s.end - s.start; }
    const t = Math.min(sg.end, sg.start + at);
    let best = null; for (const k of keys) if (k >= sg.start - 1e-4 && k < sg.end - 1e-4 && (best == null || Math.abs(k - t) < Math.abs(best - t))) best = k;
    out.add(frameAt(T, best != null && Math.abs(best - t) < total / SAMPLES ? best : t));
  }
  return [...out].sort((a, b) => a - b);
}

// spider: also where the spider is in each (spot: 0…255 per pixel, null when it isn't there), as the light on it will fall
async function readFrames(n = SAMPLES, spider = false) {
  if (planDirty) recompute();
  const c = state.clip, frames = [];
  const A = $('view').width / $('view').height, W = A >= 1 ? 480 : Math.round(240 * A) * 2, H = A >= 1 ? Math.round(240 / A) * 2 : 480;
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const resume = await parkVideo(), awake = await keepAwake(), R = new Renderer(cv), gl = R.gl, natural = resolveLook(defaultLook()), black = state.stab.on && darkMode();
  R.setSize(W, H);
  const read = () => { const p = new Uint8Array(W * H * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, p); return p; };
  try {
    for (const i of sampleTimes(n)) {
      const ts = Math.round(c.times[i] * 1e6), stop = new AbortController();
      await decodeRange(c, { fromUs: ts, toUs: ts, signal: stop.signal, onFrame: f => {
        const info = frameInfo(c, f), m = state.plan.M.subarray(4 * i, 4 * i + 4);
        R.upload(f, info, true, debandAt(i, info)); f.close();
        R.render(m, null, { raw: true, black }); const rgb = read();
        R.render(m, natural, { debugMask: true, black });   // where the picture is in focus
        const subj = read(); let spot = null;
        if (spider) {
          const sp = spotAt(c.times[i], true);
          if (sp) { R.render(m, { ...natural, spot: sp }, { debugSpot: true, black }); const q = read(); spot = new Uint8Array(W * H); let on = 0; for (let k = 0; k < spot.length; k++) { spot[k] = q[4 * k]; if (spot[k] > 120) on++; } if (on < 0.0006 * spot.length) spot = null; }
        }
        frames.push({ rgb, subj, spot, w: W, h: H });
        stop.abort();   // the rest of this group of frames isn't needed
      } });
    }
  } finally { R.dispose(); awake(); await resume(); }
  return frames;
}

// Resolves true when the light was judged (and set).
async function runAutoLight() {
  if (busy || !state.clip || state.analysing) { if (state.analysing) toast('Still measuring the clip: try again in a moment', 2000); return; }
  busy = true; pause();
  if (state.spot.on) { state.spot = { ...state.spot, on: false }; syncSpot(); }   // this lights the whole picture instead
  const btn = $('btnAutoLight'), was = btn.textContent, key = state.key;
  btn.disabled = true; btn.textContent = '✨ Looking at the clip…';
  try {
    const frames = await readFrames();
    if (state.key !== key) return;   // another clip was opened meanwhile
    const now = effLook(), res = frames.length ? autoLight(frames, now.off ? { preset: null, adj: {} } : now) : null;
    if (!res) { toast('Couldn\'t judge the light here: the picture is almost black.', 3500); return false; }
    const L = beginEdit(), said = [];
    for (const [k, v] of Object.entries(res.adj)) { setAdj(L, k, v); if (Math.abs(v) >= 0.015) said.push([k, v]); }
    lookChanged(); requestDraw();
    said.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    const list = said.slice(0, 4).map(([k, v]) => `${NAMES[k]} ${v > 0 ? '+' : '−'}${Math.abs(Math.round(v * 100))}`).join(', ');
    toast(said.length ? `✨ Auto light: ${list}${said.length > 4 ? '…' : ''}${partMode() ? ' (this part)' : ''}${res.dark ? '. Judged on the spider, not the black.' : ''}` : '✨ Already well lit: nothing needed changing.', 4500);
    return true;
  } catch (e) { console.error(e); toast(lostAccess(e) ? LOST_ACCESS : 'Auto light failed: ' + e.message, 5000); }
  finally { busy = false; btn.disabled = false; btn.textContent = was; }
}

// ── even out brightness ──
const stops = v => (v < 0.095 ? 'under 0.1 stops' : `${v.toFixed(1)} stop${v >= 0.95 && v < 1.05 ? '' : 's'}`);
const secs = v => `${v < 9.95 ? v.toFixed(1) : Math.round(v)} s`;
function syncEven() {
  if (!$('evenBox')) return;
  const a = state.analysis, measured = !!(a && a.ev), usable = evenUsable(), E = effEven(), on = E.on && usable, part = partMode();
  $('evenBox').style.display = state.clip ? '' : 'none'; if (!state.clip) return;
  $('evenOn').checked = on || (E.on && !!state.analysing); $('evenOn').disabled = measured && !usable;
  $('evenWhere').textContent = part ? `part ${activeSeg() + 1}` : 'whole clip';
  $('evenStrRow').style.display = on ? '' : 'none'; $('evenMatchRow').style.display = on ? '' : 'none';
  $('evenStr').value = E.strength; $('v-evenStr').textContent = `${Math.round(E.strength * 100)}%`;
  $('btnEvenUsual').style.display = E.at != null ? '' : 'none';
  let msg;
  if (state.analysing) msg = 'Measuring the clip…';
  else if (!measured) msg = E.on ? 'This was on in an older version of MacroCut, which measured less precisely. Tick it to measure the clip again.' : 'For clips where the exposure goes up and down, because you or the phone changed it while filming. Switching it on measures the clip first (about as long as it plays).';
  else if (!usable) msg = 'Not for this clip: on a black background the brightness changes as the spider moves through the light, and that can\'t be told apart from the exposure.';
  else {
    const s = evenSwing(), most = Math.max(s.range, s.jump), here = part ? 'this part' : 'this clip';
    msg = most < 0.4 ? `The exposure is already steady in ${here} (moves by ${stops(most)}).`
      : `${on ? '✓ Evened out' : 'Found'}: the exposure moves by ${stops(most)} in ${here}${s.jump >= 0.4 ? `, quickest at ${fmt(s.at)}` : ', slowly'}.`;
    if (on) msg += ` Held at ${E.at != null ? `the level of ${fmt(E.at)}` : 'its usual level'}. ❖ shows it as filmed.`;
    if (on && s.blown > 0.3) msg += ` For ${secs(s.blown)} a good part of the picture was filmed pure white: that detail is gone, so it stays pale.`;
    if (state.segments.length === 1 && most >= 0.4) msg += ' Only want a section? ✂️ Split either side of it (Trim tab), then come back with the playhead inside it.';
  }
  $('evenInfo').textContent = msg;
}
function evenChanged() { persist(); syncEven(); requestDraw(); }
async function setEven(on) {
  setEffEven({ on }); evenChanged();
  if (on && !(state.analysis && state.analysis.ev)) {
    if (state.analysing) while (state.analysing) await new Promise(r => setTimeout(r, 200)); else { toast('Measuring the clip\'s brightness…', 2500); await analyse(); }
    if (!(state.analysis && state.analysis.ev)) evenAllOff();
  }
  if (on && state.analysis && state.analysis.ev && !evenUsable()) { evenAllOff(); toast('Even out brightness can\'t be used on a black background', 3500); }
  evenChanged();
}
// (the playhead may have moved to another part while it measured)
function evenAllOff() { state.even = { ...state.even, on: false }; for (const s of state.segments) delete s.even; }

export function initLightTools() {
  $('autoLightRow').innerHTML = '<button class="btn-ghost" id="btnAutoLight" type="button">✨ Auto light, whole picture</button>';
  $('autoLightRow').append($('btnLookReset'));   // shows once something's changed
  $('evenBox').innerHTML = `<label class="toggle"><input type="checkbox" id="evenOn" /> Even out brightness <span class="whole" id="evenWhere">whole clip</span></label>
    <div class="control-row" id="evenStrRow"><div class="control-label">Strength <b id="v-evenStr"></b></div><input type="range" id="evenStr" min="0" max="1" step="0.05" value="1" aria-label="Even out brightness strength" /></div>
    <div class="pill-group" id="evenMatchRow"><button class="pill-btn" id="btnEvenMatch" type="button">🎯 Match this moment</button><button class="pill-btn" id="btnEvenUsual" type="button">Usual level</button></div>
    <div class="hint" id="evenInfo"></div>`;
  $('btnAutoLight').onclick = runAutoLight;
  $('evenOn').onchange = e => { setEven(e.target.checked); };
  $('evenStr').addEventListener('input', e => { setEffEven({ strength: parseFloat(e.target.value) }); evenChanged(); });
  $('evenStr').addEventListener('dblclick', () => { setEffEven({ strength: 1 }); evenChanged(); });
  $('btnEvenMatch').onclick = () => {
    const at = state.clip.times[currentIndex()]; setEffEven({ at }); evenChanged();
    toast(`🎯 ${partMode() ? 'This part' : 'The clip'} now matches the brightness at ${fmt(at)}`, 2500);
  };
  $('btnEvenUsual').onclick = () => { setEffEven({ at: null }); evenChanged(); };
  onSync(syncEven);
  syncEven();
}

export { readFrames, runAutoLight, syncEven };
