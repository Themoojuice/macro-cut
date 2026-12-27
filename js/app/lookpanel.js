// MacroCut: the Look tab (Look v3, 17 Dec 2026): sections that fold away, white balance with tap-to-pick white and a
// "filmed at the wrong kelvin" fix, light, detail, colour, an 8-colour mixer, shadow / midtone / highlight colour wheels,
// vignette, and a live histogram over the picture. Light tools (Auto light, Even out brightness): lighttools.js.
// Part of the app split out of js/app.js; controls.js builds it from initControls() and re-exports what others use.
import { hideSpot, stopPick } from './spider.js';
import { baseOf, oneSided, hasTweaks, HSL_BANDS, KEYS, GRADE_KEYS, neutralise, tempFor, filmedAt } from '../look.js';
import { $, currentM, lookAtTime, onDrawn, persist, renderScope, renderer, requestDraw, state, toast, view, editableLook, effLook } from './base.js';

// Each slider is a tweak on top of the chosen preset: 0 = the preset exactly (where every slider starts),
// right = more, left = less, all the way to the setting's limit at each end. Effects that can't go below
// nothing (sharpening with no preset) only go right. Double-tap a slider to put it back to 0.
const BAND_LABEL = { red: 'Reds', orange: 'Oranges', yellow: 'Yellows', green: 'Greens', aqua: 'Aquas', blue: 'Blues', purple: 'Purples', magenta: 'Magentas' };
const BAND_RGB = { red: '#e5484d', orange: '#f28c28', yellow: '#efcf2f', green: '#46b450', aqua: '#2bc5c5', blue: '#3b74e0', purple: '#8e5bd9', magenta: '#d94bb4' };
const BAND_ORDER = HSL_BANDS;
// sections: [id, title, open by default, slider rows [key, label]]. Light first: it's what gets adjusted most.
const SECTIONS = [
  ['light', 'Light', true, [['exposure', 'Exposure'], ['contrast', 'Contrast'], ['shadows', 'Brighten shadows'], ['highlights', 'Calm bright areas'], ['whites', 'Whites'], ['blacks', 'Blacks'], ['clarity', 'Clarity'], ['glow', 'Glow']]],
  ['wb', 'White balance', true, [['temp', 'Temperature'], ['wbTint', 'Tint']]],
  ['detail', 'Detail', true, [['cas', 'Sharpen'], ['detail', 'Hair & texture'], ['denoise', 'Smooth background']]],
  ['colour', 'Colour', true, [['saturation', 'Saturation'], ['vibrance', 'Vibrance']]],
  ['mixer', 'Colour mixer', false, BAND_ORDER.flatMap(b => [[`${b}Hue`, 'Hue'], [`${b}Sat`, 'Saturation'], [`${b}Lum`, 'Brightness']])],
  ['wheels', 'Colour wheels', false, []],
  ['finish', 'Vignette', false, [['vignette', 'Vignette']]],
];
const SECTION_KEYS = Object.fromEntries(SECTIONS.map(([id, , , rows]) => [id, id === 'wheels' ? GRADE_KEYS : rows.map(r => r[0])]));
const LOOK_HINT = {
  temp: 'Fixes the colour of the light. Right = warmer (more yellow) for a clip that looks too blue, e.g. filmed with the camera on 4000 K in 5000 K light. Left = cooler. 💧 sets it (and Tint) from something white or grey.',
  wbTint: 'Fixes a green or pink cast. Right = pinker, left = greener. Light through leaves often films green.',
  exposure: 'Like the camera\'s exposure: brighter or darker in stops (±50 = 1 stop). Bright areas roll off smoothly instead of burning out.',
  whites: 'Moves only the very brightest parts. Right makes whites brighter (they can blow out), left pulls them back.',
  blacks: 'Moves only the darkest parts. Left makes blacks deeper and punchier, right lifts them for a softer, faded look.',
  clarity: 'Shape and depth: brings out the shading of the body and legs, good for flat light. Leaves outlines alone, so no halos. Left is softer and dreamier.',
  glow: 'A soft glow around the bright parts, as if lit from within. Made for UV clips on black. In daylight only glints brighter than the rest of the picture glow, so expect a shimmer at most.',
  cas: 'Crisper fine edges. Grain in the blurry background isn\'t sharpened.',
  detail: 'Makes hairs, eye facets and leaf texture stand out without outlining the spider.',
  denoise: 'Irons out grain and blotchy compression in the out-of-focus background; the spider is left alone. Little to do on an already clean background.',
  saturation: 'How strong every colour is. All the way left is black and white.',
  vibrance: 'Boosts dull colours more than ones that are already strong, so bright patches on the spider don\'t go garish.',
  vignette: 'Left darkens the corners to pull the eye to the middle; right lightens them.',
};
const MIXER_HINT = 'Change one colour without touching the rest: pick a colour, then shift its hue, make it stronger or weaker, brighter or darker. Greys are left alone. Handy to calm a loud green leaf so the spider stands out, or to push the reds and oranges of a peacock spider.';
const WHEELS_HINT = 'Tint the shadows, midtones and highlights separately: drag the dot towards a colour (from anywhere on the wheel). Double-tap a wheel to clear it. Pure black stays black.';
const PRESET_NOTE = {
  natural: '<b>Natural</b>: crisp edges, a little hair detail, gentle colour.',
  pop: '<b>Spood pop</b>: strong hair and eye detail, smoother background, punchier colour and shine.',
  uv: '<b>UV glow</b>: for glowing (UV-lit) spiders on black: a true black background, the glow\'s colour brought out without blowing out, pale patches kept from going blotchy cyan.',
  none: '<b>No preset</b>: the clip as filmed, plus only your changes.',
};
// coloured tracks: what direction each end goes (as in other editors)
const TRACK = {
  temp: 'linear-gradient(to right, #3f6fd1, #5d6b80 50%, #d8a23a)',
  wbTint: 'linear-gradient(to right, #3fae55, #5d6b80 50%, #c94fb4)',
};
const KELVINS = [2500, 2800, 3200, 3500, 4000, 4500, 5000, 5500, 6000, 6500, 7000, 7500, 8000];
const KEY_OPEN = 'macrocut.lookOpen', KEY_K = 'macrocut.wbKelvin', KEY_SCOPE = 'macrocut.scope';
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};
const signed = n => n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';

let lookRows = [], sectionEls = {}, band = 'red', wheels = [], pickingWhite = false;

// The look being edited. Changing anything while Off means "start from the clip as filmed": no preset, just this.
function beginEdit() {
  const L = editableLook();
  if (L.off) { L.off = false; L.preset = null; L.adj = {}; }
  return L;
}
function setAdj(L, key, v) { if (Math.abs(v) < 1e-4) delete L.adj[key]; else L.adj[key] = Math.max(-1, Math.min(1, v)); }

function lookChanged() { syncLookUI(); renderScope(); requestDraw(); persist(); }

function syncLookUI() {
  if (!lookRows.length) return;
  const L = effLook(), base = baseOf(L);
  for (const { key, row, inp, b } of lookRows) {
    const one = oneSided(key, base), a = Math.round((L.adj[key] || 0) * 100), shown = one ? Math.max(0, a) : a;
    inp.min = one ? 0 : -100; inp.value = shown;
    row.classList.toggle('two-sided', !one);
    const lo = one ? 0 : -100, z = (0 - lo) / (100 - lo) * 100, v = (shown - lo) / (100 - lo) * 100;
    // track fill runs from the 0 mark to the thumb (thumb travel is inset by half its width)
    const px = q => `calc(11px + (100% - 22px) * ${q / 100})`;
    inp.style.setProperty('--f0', px(Math.min(z, v))); inp.style.setProperty('--f1', px(Math.max(z, v)));
    b.textContent = signed(shown);
  }
  $('lookSliders').classList.toggle('look-off', !!L.off);
  document.querySelectorAll('#lookPresets .pill-btn').forEach(btn =>
    btn.classList.toggle('active', btn.dataset.preset === 'off' ? !!L.off : !L.off && L.preset === btn.dataset.preset));
  const tweaked = hasTweaks(L);
  $('lookStatus').innerHTML = L.off
    ? '<b>Off</b>: showing the clip exactly as filmed. Tap Off again to bring your look back.'
    : PRESET_NOTE[L.preset || 'none'] + (tweaked ? ' Plus your changes.' : ' Sliders start at 0 = the preset as-is.');
  $('btnLookReset').style.display = tweaked ? '' : 'none';
  // a dot on each section with changes in it (so a folded one still tells you)
  for (const [id, el] of Object.entries(sectionEls)) el.classList.toggle('changed', SECTION_KEYS[id].some(k => Math.abs(L.adj[k] || 0) > 1e-6));
  // colour mixer: swatches with changes get a ring; only the picked colour's sliders show
  document.querySelectorAll('#lookMixerBands .band').forEach(s => {
    const bk = s.dataset.band;
    s.classList.toggle('active', bk === band);
    s.classList.toggle('changed', ['Hue', 'Sat', 'Lum'].some(x => Math.abs(L.adj[bk + x] || 0) > 1e-6));
  });
  for (const r of lookRows) if (r.band) r.row.style.display = r.band === band ? '' : 'none';
  const bl = $('lookMixerName'); if (bl) bl.textContent = BAND_LABEL[band];
  // white balance: what the temperature means in kelvin
  const t = L.off ? 0 : (L.adj.temp || 0), kw = +$('wbWanted').value;
  $('wbMeaning').textContent = Math.abs(t) > 0.004
    ? `Temperature ${signed(Math.round(t * 100))} fixes a clip filmed at about ${Math.round(filmedAt(t, kw) / 50) * 50} K to look like ${kw} K.`
    : '';
  for (const w of wheels) w.draw(L);
}

// ── white balance extras: 💧 pick white, and "filmed at … should be …" ──
function wbExtras(body) {
  const pick = document.createElement('div'); pick.className = 'wb-row';
  pick.innerHTML = `<button class="pill-btn" id="btnPickWhite">💧 Tap something white or grey</button>`;
  const fix = document.createElement('div'); fix.className = 'wb-row wb-fix';
  const opts = sel => KELVINS.map(k => `<option value="${k}"${k === sel ? ' selected' : ''}>${k} K</option>`).join('');
  const K = store.get(KEY_K, { filmed: 4000, wanted: 5000 });
  fix.innerHTML = `<span>Filmed at</span><select id="wbFilmed">${opts(K.filmed)}</select><span>should be</span><select id="wbWanted">${opts(K.wanted)}</select><button class="pill-btn" id="btnWbFix">Fix</button>`;
  const mean = document.createElement('div'); mean.className = 'hint'; mean.id = 'wbMeaning';
  body.append(pick, fix, mean);
  const saveK = () => store.set(KEY_K, { filmed: +$('wbFilmed').value, wanted: +$('wbWanted').value });
  $('wbFilmed').onchange = saveK;
  $('wbWanted').onchange = () => { saveK(); syncLookUI(); };
  $('btnWbFix').onclick = () => {
    const kf = +$('wbFilmed').value, kw = +$('wbWanted').value, L = beginEdit();
    const t = tempFor(kf, kw), want = (1e6 / kf - 1e6 / kw) / 150;
    setAdj(L, 'temp', t); delete L.adj.wbTint;
    lookChanged();
    toast(kf === kw ? 'Temperature back to as filmed' : Math.abs(want) > 1 ? `That's more than the slider goes: set as far as it goes (${kf} K → about ${Math.round(filmedAt(t, kw))} K)` : `Temperature ${signed(Math.round(t * 100))}: ${kf} K → ${kw} K`, 2600);
  };
  $('btnPickWhite').onclick = () => {
    if (!state.clip) return;
    stopPick(); pickingWhite = !pickingWhite;
    $('btnPickWhite').classList.toggle('active', pickingWhite);
    view.classList.toggle('picking', pickingWhite);
    toast(pickingWhite ? 'Tap the picture on something that should be white or grey (not blown out)' : 'Cancelled', pickingWhite ? 0 : 1200);
  };
}
// Read the clip as filmed (no look) under the tapped spot and set temperature + tint so that spot comes out grey.
function pickWhiteAt(e) {
  pickingWhite = false; $('btnPickWhite').classList.remove('active'); view.classList.remove('picking');
  if (!renderer || !state.clip) return;
  const r = view.getBoundingClientRect(), W = view.width, H = view.height;
  const cx = Math.round((e.clientX - r.left) / r.width * W), cy = Math.round((e.clientY - r.top) / r.height * H);
  const rad = Math.max(2, Math.round(H * 0.012)), x0 = Math.max(0, cx - rad), y0 = Math.max(0, cy - rad);
  const w = Math.min(W, cx + rad + 1) - x0, h = Math.min(H, cy + rad + 1) - y0;
  if (w <= 0 || h <= 0) return;
  renderer.render(currentM(), lookAtTime(state.mediaTime), { raw: true, pxScale: 1 });
  const gl = renderer.gl, px = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(x0, H - y0 - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  requestDraw();
  const toLin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  const sum = [0, 0, 0]; let n = 0, hot = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (Math.max(px[i], px[i + 1], px[i + 2]) >= 253) { hot++; continue; }   // blown pixels have lost their colour
    for (let c = 0; c < 3; c++) sum[c] += toLin(px[i + c] / 255); n++;
  }
  const res = n > px.length / 16 ? neutralise(sum.map(s => s / n)) : null;
  if (!res) {
    toast(hot > n ? 'That spot is blown out (pure white): tap something light grey or white that still has detail' : 'Too dark to judge: tap something white or light grey', 4000);
    return;
  }
  const L = beginEdit();
  setAdj(L, 'temp', res.temp); setAdj(L, 'wbTint', res.tint);
  lookChanged();
  const odd = Math.abs(res.temp) > 0.8 || Math.abs(res.tint) > 0.8;
  toast(`White balance set from that spot: Temperature ${signed(Math.round(res.temp * 100))}, Tint ${signed(Math.round(res.tint * 100))}${res.clamped ? ' (as far as the sliders go)' : ''}.${odd ? ' That\'s a big change: was the spot really white or grey? Undo with ↶ if not.' : ''}`, odd ? 5000 : 3500);
}

// ── colour wheels ──
function oklabToSrgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  return lin.map(c => { c = Math.max(0, Math.min(1, c)); return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)); });
}
function makeWheel(holder, title, kx, ky) {
  const box = document.createElement('div'); box.className = 'wheel';
  const S = 96, dpr = Math.min(2, window.devicePixelRatio || 1), cv = document.createElement('canvas');
  cv.width = cv.height = Math.round(S * dpr); cv.style.width = cv.style.height = `${S}px`;
  const cap = document.createElement('div'); cap.className = 'wheel-cap';
  box.append(cv, cap); holder.appendChild(box);
  // the ring: OKLab hue around, colourfulness outwards (the same a/b directions the wheel adds), drawn once
  const R = cv.width / 2 - 2 * dpr, bg = document.createElement('canvas'); bg.width = bg.height = cv.width;
  const g = bg.getContext('2d'), img = g.createImageData(bg.width, bg.height);
  for (let y = 0; y < bg.height; y++) for (let x = 0; x < bg.width; x++) {
    const dx = (x + 0.5 - bg.width / 2) / R, dy = -(y + 0.5 - bg.height / 2) / R, rr = Math.hypot(dx, dy), o = 4 * (y * bg.width + x);
    if (rr > 1) continue;
    const [r, gg, b] = oklabToSrgb(0.62, 0.13 * dx, 0.13 * dy), edge = Math.min(1, (1 - rr) * R / 1.2);
    img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = Math.round(255 * edge);
  }
  g.putImageData(img, 0, 0);
  const W = {
    draw(L) {
      const x = L.off ? 0 : (L.adj[kx] || 0), y = L.off ? 0 : (L.adj[ky] || 0), c = cv.getContext('2d'), h = cv.width / 2;
      c.clearRect(0, 0, cv.width, cv.height); c.drawImage(bg, 0, 0);
      c.strokeStyle = 'rgba(255,255,255,0.25)'; c.lineWidth = dpr;
      c.beginPath(); c.moveTo(h - 6 * dpr, h); c.lineTo(h + 6 * dpr, h); c.moveTo(h, h - 6 * dpr); c.lineTo(h, h + 6 * dpr); c.stroke();
      const px = h + x * R, py = h - y * R;
      c.beginPath(); c.arc(px, py, 7 * dpr, 0, 2 * Math.PI); c.fillStyle = 'rgba(0,0,0,0.35)'; c.fill();
      c.lineWidth = 2.5 * dpr; c.strokeStyle = '#fff'; c.stroke();
      const amt = Math.round(Math.hypot(x, y) * 100);
      cap.textContent = amt ? `${title} ${amt}` : title;
      box.classList.toggle('changed', amt > 0);
    },
  };
  // drag from anywhere: the dot moves with the finger (relative, so a small wheel stays precise)
  let start = null, lastTap = 0;
  cv.addEventListener('pointerdown', e => {
    e.preventDefault(); cv.setPointerCapture(e.pointerId);
    const now = performance.now();
    if (now - lastTap < 350) { lastTap = 0; const L = beginEdit(); delete L.adj[kx]; delete L.adj[ky]; lookChanged(); start = null; return; }
    lastTap = now;
    const L = effLook();
    start = { x: e.clientX, y: e.clientY, vx: L.off ? 0 : (L.adj[kx] || 0), vy: L.off ? 0 : (L.adj[ky] || 0) };
  });
  cv.addEventListener('pointermove', e => {
    if (!start) return;
    const k = 0.9 / (S / 2);
    let x = start.vx + (e.clientX - start.x) * k, y = start.vy - (e.clientY - start.y) * k;
    const m = Math.hypot(x, y); if (m > 1) { x /= m; y /= m; }
    const L = beginEdit(); setAdj(L, kx, x); setAdj(L, ky, y); lookChanged();
  });
  const end = () => { start = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  return W;
}

// ── live histogram over the picture (Look tab only) ──
let scopeQueued = false, scopeT = 0, scopeCtx = null;
function scopeVisible() { return state.tab === 'tab-look' && !!state.clip && store.get(KEY_SCOPE, true); }
function syncScopeBox() {
  const on = state.tab === 'tab-look' && !!state.clip, big = store.get(KEY_SCOPE, true);
  $('lookScope').style.display = on && big ? '' : 'none';
  $('lookScopeChip').style.display = on && !big ? '' : 'none';
  if (on && big) queueScope();
}
function queueScope() {
  if (scopeQueued || !scopeVisible()) return;
  scopeQueued = true;
  const wait = Math.max(0, 180 - (performance.now() - scopeT));   // ≤ ~5 a second while playing
  setTimeout(() => requestAnimationFrame(() => { scopeQueued = false; drawScope(); }), wait);
}
function drawScope() {
  if (!scopeVisible()) return;
  scopeT = performance.now();
  const cv = $('lookScopeCanvas'), W = 64, H = 36;
  if (!scopeCtx) { const c = document.createElement('canvas'); c.width = W; c.height = H; scopeCtx = c.getContext('2d', { willReadFrequently: true }); }
  const mixed = state.compare || state.split != null;
  scopeCtx.drawImage(view, 0, 0, W, H);
  const d = scopeCtx.getImageData(0, 0, W, H).data, N = 48, hist = [new Float32Array(N), new Float32Array(N), new Float32Array(N)];
  let blown = 0, black = 0;
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) hist[c][Math.min(N - 1, d[i + c] * N >> 8)]++;
    if (Math.max(d[i], d[i + 1], d[i + 2]) >= 252) blown++;
    if (d[i] + d[i + 1] + d[i + 2] <= 9) black++;
  }
  const g = cv.getContext('2d'), w = cv.width, h = cv.height, px = W * H;
  g.clearRect(0, 0, w, h);
  const max = Math.max(...hist.map(a => Math.max(...a.subarray(1, N - 1)))) || 1;
  g.globalCompositeOperation = 'lighter';
  ['rgba(255,70,70,0.75)', 'rgba(70,220,90,0.75)', 'rgba(80,120,255,0.8)'].forEach((col, c) => {
    g.fillStyle = col; g.beginPath(); g.moveTo(0, h);
    for (let k = 0; k < N; k++) g.lineTo((k + 0.5) / N * w, h - Math.min(1, Math.sqrt(hist[c][k] / max)) * (h - 2));
    g.lineTo(w, h); g.closePath(); g.fill();
  });
  g.globalCompositeOperation = 'source-over';
  const pb = blown / px * 100, pk = black / px * 100;
  $('lookScopeNote').innerHTML = mixed ? 'with ❖ / ◧ on' : [
    pk >= 0.5 ? `<span class="warn">◀ ${pk < 10 ? pk.toFixed(1) : Math.round(pk)}% black</span>` : '',
    pb >= 0.5 ? `<span class="warn">${pb < 10 ? pb.toFixed(1) : Math.round(pb)}% blown ▶</span>` : '',
  ].filter(Boolean).join(' ');
}

export function buildLookPanel() {
  const host = $('lookSliders'), open = store.get(KEY_OPEN, {});
  lookRows = []; sectionEls = {}; wheels = [];
  for (const [id, title, def, rows] of SECTIONS) {
    const sec = document.createElement('div'); sec.className = 'look-sec'; sec.dataset.sec = id;
    const head = document.createElement('button'); head.className = 'look-sec-head'; head.type = 'button';
    head.innerHTML = `<span class="chev">▸</span><span class="t">${title}</span><span class="dot" aria-label="changed"></span>`;
    const body = document.createElement('div'); body.className = 'look-sec-body';
    const isOpen = open[id] ?? def;
    sec.classList.toggle('open', isOpen);
    head.onclick = () => { const o = !sec.classList.contains('open'); sec.classList.toggle('open', o); const s = store.get(KEY_OPEN, {}); s[id] = o; store.set(KEY_OPEN, s); };
    sec.append(head, body); host.appendChild(sec); sectionEls[id] = sec;
    if (id === 'wb') wbExtras(body);
    if (id === 'light') { const r = document.createElement('div'); r.id = 'autoLightRow'; body.append(r); }   // js/app/lighttools.js fills these
    if (id === 'mixer') {
      const sw = document.createElement('div'); sw.className = 'mixer-bands'; sw.id = 'lookMixerBands';
      for (const b of BAND_ORDER) {
        const s = document.createElement('button'); s.type = 'button'; s.className = 'band'; s.dataset.band = b;
        s.style.setProperty('--c', BAND_RGB[b]); s.setAttribute('aria-label', BAND_LABEL[b]);
        s.onclick = () => { band = b; syncLookUI(); };
        sw.appendChild(s);
      }
      const nm = document.createElement('div'); nm.className = 'mixer-name';
      nm.innerHTML = `<b id="lookMixerName"></b> <button class="look-info" aria-label="What does this do?">ⓘ</button>`;
      nm.querySelector('.look-info').onclick = () => toast(MIXER_HINT, 6000);
      body.append(sw, nm);
    }
    if (id === 'wheels') {
      const wr = document.createElement('div'); wr.className = 'wheels';
      const info = document.createElement('div'); info.className = 'hint';
      info.innerHTML = 'Drag a dot towards a colour. Double-tap a wheel to clear it. <button class="look-info" aria-label="What does this do?">ⓘ</button>';
      info.querySelector('.look-info').onclick = () => toast(WHEELS_HINT, 5000);
      body.append(wr, info);
      wheels = [makeWheel(wr, 'Shadows', 'shadeX', 'shadeY'), makeWheel(wr, 'Midtones', 'midX', 'midY'), makeWheel(wr, 'Highlights', 'lightX', 'lightY')];
    }
    for (const [key, label] of rows) {
      const bandOf = id === 'mixer' ? key.replace(/(Hue|Sat|Lum)$/, '') : null;
      const row = document.createElement('div'); row.className = 'control-row look-row'; row.dataset.key = key;
      row.innerHTML = `<div class="control-label"><span>${label}${LOOK_HINT[key] ? ' <button class="look-info" aria-label="What does this do?">ⓘ</button>' : ''}</span><b></b></div><div class="slider-wrap"><input type="range" min="-100" max="100" step="1" value="0" aria-label="${bandOf ? BAND_LABEL[bandOf] + ' ' : ''}${label}" /></div>`;
      const info = row.querySelector('.look-info');
      if (info) info.onclick = () => toast(LOOK_HINT[key], 5000);
      const inp = row.querySelector('input'), b = row.querySelector('b');
      if (TRACK[key]) { row.classList.add('coloured'); inp.style.setProperty('--track', TRACK[key]); }
      if (bandOf) {   // mixer tracks show what the slider does to that colour
        const c = BAND_RGB[bandOf], i = BAND_ORDER.indexOf(bandOf), prev = BAND_RGB[BAND_ORDER[(i + 7) % 8]], next = BAND_RGB[BAND_ORDER[(i + 1) % 8]];
        row.classList.add('coloured');
        inp.style.setProperty('--track', key.endsWith('Hue') ? `linear-gradient(to right, ${prev}, ${c} 50%, ${next})`
          : key.endsWith('Sat') ? `linear-gradient(to right, #6b6f78, ${c})` : `linear-gradient(to right, #111, ${c} 50%, #f4f4f4)`);
      }
      inp.addEventListener('input', () => { const L = beginEdit(); setAdj(L, key, parseInt(inp.value, 10) / 100); lookChanged(); });
      // Double-tap to reset. Touch browsers don't fire dblclick on sliders, so time the taps ourselves.
      let lastTap = 0, lastX = 0;
      const reset = () => { const L = editableLook(); delete L.adj[key]; lookChanged(); };
      inp.addEventListener('pointerdown', e => {
        const now = performance.now();
        if (now - lastTap < 350 && Math.abs(e.clientX - lastX) < 40) { lastTap = 0; setTimeout(reset, 0); }
        else { lastTap = now; lastX = e.clientX; }
      });
      inp.addEventListener('dblclick', reset);
      body.appendChild(row);
      lookRows.push({ key, row, inp, b, band: bandOf });
    }
    if (id === 'light') { const r = document.createElement('div'); r.id = 'evenBox'; body.append(r); }
  }
  document.querySelectorAll('#lookPresets .pill-btn').forEach(btn => btn.onclick = () => {
    const L = editableLook(), p = btn.dataset.preset;
    if (p === 'off') L.off = !L.off;
    else { L.preset = !L.off && L.preset === p ? null : p; L.off = false; }   // tap the lit one again to switch it off
    lookChanged();
  });
  $('btnLookReset').onclick = () => { const L = editableLook(); L.adj = {}; L.off = false; lookChanged(); toast('Sliders back to 0', 1200); };
  // picking white: the next tap on the picture (Look tab) is the sample
  view.addEventListener('pointerdown', e => { if (pickingWhite && state.tab === 'tab-look') { e.stopImmediatePropagation(); pickWhiteAt(e); } }, true);
  // histogram
  $('lookScope').onclick = () => { store.set(KEY_SCOPE, false); syncScopeBox(); };
  $('lookScopeChip').onclick = () => { store.set(KEY_SCOPE, true); syncScopeBox(); };
  onDrawn(syncScopeBox);
  syncLookUI();
}
// Called when the tab or the clip changes.
export function lookTabShown() {
  if (state.tab !== 'tab-look') hideSpot();
  if (state.tab !== 'tab-look' && pickingWhite) { pickingWhite = false; $('btnPickWhite').classList.remove('active'); view.classList.remove('picking'); }
  syncScopeBox();
}

export { KEYS, beginEdit, lookChanged, setAdj, syncLookUI };
