// MacroCut: the stacking game. After every 📚 Stack: a score card (1000 points over six measures, a grade), then where
// that stack ranks among all your stacks so far. Scores live on the phone with a small picture of each stack; the
// leaderboard can be opened from the Stills sheet any time. Measures and points: js/stackscore.js.
// Part of the app split out of js/app.js; stills.js calls it.
import { SCORE_V, MEASURES, lumaOf, measureStill, shakeOf, scoreStack, rankOf } from '../stackscore.js';
import { saveStackEntry, loadStackEntries, deleteStackEntry } from '../store.js';
import { $, state, toast } from './base.js';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const day = ms => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
const ordinal = n => `#${n}`;

// The look used to judge a stack: yours, minus sharpening / texture / smoothing (so a stronger Sharpen can't buy points;
// colour and light stay, since exposure is judged as you'll see it).
export const scoreLookOf = L => ({ ...L, cas: 0, detail: 0, denoise: 0, clarity: 0, glow: 0 });

async function thumbJpeg(blob, px = 320) {
  const bmp = await createImageBitmap(blob), k = px / Math.max(bmp.width, bmp.height);
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k)) : Object.assign(document.createElement('canvas'), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, c.width, c.height); if (bmp.close) bmp.close();
  return c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: 0.82 }) : new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
}

// Score a finished stack (res from engine.stackStill with scoreLook) and keep it. Returns the entry, or null.
export async function scoreAndKeep(shot, res) {
  const st = res.stats;
  if (!st || !st.still || !st.single) return null;
  await new Promise(r => setTimeout(r, 30));   // let "Scoring…" show: the measuring takes about half a second
  const { w, h } = st.still, a = lumaOf(st.still.data, w, h), b = lumaOf(st.single.data, w, h);
  // measured at HD size; a still smaller than HD is judged as it would look shown at HD (its blur scaled up)
  const short = st.outShort || Math.min(w, h);
  const m = measureStill(a.Y, b.Y, a.mx, w, h, short < 1080 ? 1080 / short : 1);
  if (m.empty) return null;
  const raw = { ...m, jitter: shakeOf(st.moves), offered: st.offered, lined: st.lined, frames: res.frames };
  const score = scoreStack(raw);
  state.lastStackScore = score && { total: score.total, grade: score.grade, parts: Object.fromEntries(score.parts.map(p => [p.id, p.pts])), raw };   // for tests
  if (self.MC_SCORE_DEBUG) self.MC_SCORE_DEBUG = { still: st.still, single: st.single };
  if (!score) return null;
  const I = state.inat && state.inat.key === state.key ? state.inat : null;
  const entry = {
    id: `stack:${Date.now()}`, v: SCORE_V, date: Date.now(), total: score.total, grade: score.grade,
    parts: Object.fromEntries(score.parts.map(p => [p.id, p.pts])), raw,
    clip: (state.clip && state.clip.name) || '', clipKey: state.key || '', i: shot.i, t: shot.t,
    species: (I && I.species.trim()) || '', thumb: await thumbJpeg(res.blob),
  };
  try {
    // stacking the same moment again replaces it (a new look, or a second go): one entry per moment
    const all = await loadStackEntries();
    for (const e of all) if (e.clipKey && e.clipKey === entry.clipKey && e.i === entry.i) await deleteStackEntry(e.id);
    await saveStackEntry(entry);
  } catch (e) { console.error(e); toast('Couldn\'t save the score on this phone (storage blocked or full)', 3000); }
  return { entry, score };
}

// All saved scores, rescored if the measures have changed since they were saved (the raw measurements are kept).
async function allEntries() {
  let all = [];
  try { all = await loadStackEntries(); } catch (e) { return []; }
  for (const e of all) if (e.v !== SCORE_V && e.raw) {
    const s = scoreStack(e.raw);
    if (s) { Object.assign(e, { v: SCORE_V, total: s.total, grade: s.grade, parts: Object.fromEntries(s.parts.map(p => [p.id, p.pts])) }); saveStackEntry(e).catch(() => {}); }
  }
  return all.filter(e => typeof e.total === 'number').sort((x, y) => y.total - x.total || y.date - x.date);
}

// ── the cards ──
let urls = [];
const thumbUrl = e => { if (!e.thumb) return ''; const u = URL.createObjectURL(e.thumb); urls.push(u); return u; };
function closeCards() { const o = $('scoreOverlay'); o.classList.remove('open'); o.innerHTML = ''; urls.forEach(u => URL.revokeObjectURL(u)); urls = []; }
function overlay() {
  let o = $('scoreOverlay');
  if (!o) { o = document.createElement('div'); o.id = 'scoreOverlay'; o.className = 'score-overlay'; document.body.appendChild(o); }
  o.innerHTML = ''; o.classList.add('open');
  o.onclick = e => { if (e.target === o) closeCards(); };
  return o;
}
function countUp(el, to, ms = 1100) {
  const t0 = performance.now();
  const step = now => { const u = Math.min(1, (now - t0) / ms), e = 1 - (1 - u) ** 3; el.textContent = Math.round(to * e); if (u < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
const label = e => e.species || (e.clip || 'clip').replace(/\.[^.]+$/, '');

export function showScoreCard({ entry, score }) {
  const o = overlay(), card = document.createElement('div'); card.className = 'score-card';
  card.innerHTML = `<div class="sc-kicker">STACK SCORE</div>
    <div class="sc-top"><img class="sc-thumb" alt="" src="${thumbUrl(entry)}"><div class="sc-total"><div class="sc-num">0</div><div class="sc-of">/ 1000</div></div>
      <div class="sc-grade g-${score.grade}">${score.grade}</div></div>
    <div class="sc-title">${esc(score.title)}</div>
    <div class="sc-parts">${score.parts.map((p, k) => `<button class="sc-part" data-k="${k}" type="button">
      <span class="sc-ic">${p.icon}</span><span class="sc-name">${esc(p.name)}</span><span class="sc-pts"><b>${p.pts}</b>/${p.max}</span>
      <span class="sc-bar"><i style="--w:${Math.round(p.frac * 100)}%; --d:${0.25 + 0.12 * k}s"></i></span>
      <span class="sc-fact">${esc(p.fact)}</span></button>`).join('')}</div>
    <div class="sc-btns"><button class="btn-ghost" id="scClose" type="button">Close</button><button class="btn-primary" id="scNext" type="button">Ranking ▸</button></div>`;
  o.appendChild(card);
  countUp(card.querySelector('.sc-num'), score.total);
  requestAnimationFrame(() => card.classList.add('go'));
  card.querySelectorAll('.sc-part').forEach(b => b.onclick = () => toast(MEASURES[+b.dataset.k].about, 3500));
  $('scClose').onclick = closeCards;
  $('scNext').onclick = () => showRankCard(entry);
}

export async function showRankCard(entry) {
  const all = await allEntries();
  const me = all.find(e => e.id === entry.id) || entry;
  const others = all.filter(e => e.id !== me.id);
  const { rank, of, top } = rankOf(me.total, others.map(e => e.total));
  const best = others.length && me.total > Math.max(...others.map(e => e.total));
  const avg = others.length ? others.reduce((s, e) => s + e.total, 0) / others.length : null;
  // measures this stack beat every earlier one on
  const records = others.length >= 2 ? MEASURES.filter(m => (me.parts[m.id] ?? 0) > Math.max(...others.map(e => e.parts[m.id] ?? 0))).map(m => `${m.icon} Best ${m.name.toLowerCase()} yet`) : [];
  const o = overlay(), card = document.createElement('div'); card.className = 'score-card rank';
  const row = (e, n) => `<div class="lb-row${e.id === me.id ? ' me' : ''}"><span class="lb-n">${n}</span><img alt="" src="${thumbUrl(e)}"><span class="lb-who">${esc(label(e))}<small>${day(e.date)}</small></span><span class="lb-score">${e.total}<em class="g-${e.grade}">${e.grade}</em></span></div>`;
  const pos = all.findIndex(e => e.id === me.id), topRows = all.slice(0, 5);
  let rows = topRows.map((e, k) => row(e, k + 1)).join('');
  if (pos >= 5) rows += `<div class="lb-gap">⋯</div>` + row(me, pos + 1);
  card.innerHTML = `<div class="sc-kicker">RANKING</div>
    <div class="rk-big">${ordinal(rank)}<span> of ${of}</span></div>
    <div class="rk-sub">${of === 1 ? 'Your first scored stack: the bar is set.' : best ? '🏆 New personal best!' : rank <= of / 2 ? `Top ${top}% of your stacks` : `Beats ${of - rank} of your ${of - 1} other stack${of > 2 ? 's' : ''}`}${avg != null ? ` · ${me.total >= avg ? '+' : '−'}${Math.round(Math.abs(me.total - avg))} on your average` : ''}</div>
    ${records.length ? `<div class="rk-badges">${records.map(r => `<span>${esc(r)}</span>`).join('')}</div>` : ''}
    <div class="lb">${rows}</div>
    <div class="sc-btns"><button class="btn-ghost" id="rkBack" type="button">◂ Score</button><button class="btn-primary" id="rkDone" type="button">Done</button></div>`;
  o.appendChild(card);
  requestAnimationFrame(() => card.classList.add('go'));
  $('rkDone').onclick = closeCards;
  $('rkBack').onclick = () => { const s = scoreStack(me.raw); if (s) showScoreCard({ entry: me, score: s }); };
}

// The whole leaderboard (from the Stills sheet), with a way to drop entries.
export async function showLeaderboard() {
  const all = await allEntries();
  const o = overlay(), card = document.createElement('div'); card.className = 'score-card rank lb-all';
  const render = list => {
    card.innerHTML = `<div class="sc-kicker">ALL STACKS · ${list.length}</div>
      ${list.length ? '' : '<div class="rk-sub">No scored stacks yet. Stack a moment (📚) and it gets scored.</div>'}
      <div class="lb">${list.map((e, k) => `<div class="lb-row" data-id="${esc(e.id)}"><span class="lb-n">${k + 1}</span><img alt="" src="${thumbUrl(e)}"><span class="lb-who">${esc(label(e))}<small>${day(e.date)}</small></span><span class="lb-score">${e.total}<em class="g-${e.grade}">${e.grade}</em></span><button class="lb-del" type="button" aria-label="Remove">✕</button></div>`).join('')}</div>
      <div class="sc-btns"><button class="btn-primary" id="lbDone" type="button">Done</button></div>`;
    $('lbDone').onclick = closeCards;
    card.querySelectorAll('.lb-row').forEach(r => {
      r.querySelector('.lb-del').onclick = async ev => {
        ev.stopPropagation();
        if (!r.classList.contains('arm')) { r.classList.add('arm'); r.querySelector('.lb-del').textContent = 'Remove?'; return; }
        await deleteStackEntry(r.dataset.id).catch(() => {});
        render(list.filter(e => e.id !== r.dataset.id));
      };
      r.onclick = () => { const e = list.find(x => x.id === r.dataset.id), s = e && scoreStack(e.raw); if (s) showScoreCard({ entry: e, score: s }); };
    });
  };
  o.appendChild(card);
  render(all);
  requestAnimationFrame(() => card.classList.add('go'));
}

export async function stackCount() { try { return (await loadStackEntries()).length; } catch (e) { return 0; } }
