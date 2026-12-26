// The settings one clip gets in a queue (js/app/clips.js picks them, js/app/batch.js carries them out). Pure: no DOM.
import { cloneLook, defaultLook, normLook, PRESETS } from './look.js';

// level: steadiness ('off' or a LEVELS key); even: Even out brightness; auto: Auto light, or spider: Light the spider (one or
// the other), with the look's Exposure slider added on top; look: an ordinary look (its Sharpen and Exposure sliders are the two on the settings bar);
// asIs: leave the clip exactly as it was edited by hand
export const defaultCfg = () => ({ level: 'medium', even: false, auto: false, spider: false, look: defaultLook(), asIs: false });
export const cloneCfg = c => ({ ...c, look: cloneLook(c.look) });
const STEADY = { off: 'Not steadied', mild: 'Mild', medium: 'Medium', max: 'Max' };
export function normCfg(c) {
  const d = defaultCfg(); if (!c || typeof c !== 'object') return d;
  return { level: STEADY[c.level] ? c.level : d.level, even: !!c.even, auto: !!c.auto && !c.spider, spider: !!c.spider, look: normLook(c.look), asIs: !!c.asIs };
}
// Slider position, −100…100, as the Look tab shows it
export const sliderOf = (cfg, key) => (cfg.look.off ? 0 : Math.round((cfg.look.adj[key] || 0) * 100));
// Moving a slider while the look is "as filmed" starts from the clip as filmed, like the Look tab
export function setSlider(cfg, key, v) {
  const L = cfg.look; if (L.off) { L.off = false; L.preset = null; L.adj = {}; }
  if (Math.abs(v) < 0.5) delete L.adj[key]; else L.adj[key] = Math.max(-1, Math.min(1, v / 100));
}
// Another preset keeps the two sliders where they are
export function setPreset(cfg, preset) {
  const { cas, exposure } = cfg.look.off ? {} : cfg.look.adj, L = defaultLook();
  if (preset === 'off') L.off = true;
  else { L.preset = PRESETS[preset] ? preset : null; if (cas) L.adj.cas = cas; if (exposure) L.adj.exposure = exposure; }
  cfg.look = L;
}
export const sameLook = (a, b) => JSON.stringify(normLook(a)) === JSON.stringify(normLook(b));
const signed = n => (n > 0 ? `+${n}` : `−${-n}`);
const NAMES = { natural: 'Natural', pop: 'Spood pop', uv: 'UV glow' };
// In words, shortest first: badges on a thumbnail (short) or a line in the list
export function cfgWords(cfg, short = false) {
  if (cfg.asIs) return [short ? '✏️ My edit' : 'Your own edit, as it is'];
  const out = [short && cfg.level === 'off' ? 'Not steady' : cfg.level === 'off' || short ? STEADY[cfg.level] : `${STEADY[cfg.level]} steady`], s = sliderOf(cfg, 'cas'), e = sliderOf(cfg, 'exposure');
  if (cfg.even) out.push(short ? 'Even' : 'Brightness evened out');
  if (cfg.spider) out.push(short ? '🕷 Lit' : 'Light on the spider'); else if (cfg.auto) out.push(short ? 'Auto' : 'Auto light');
  if (e) out.push(`${short ? '☀' : 'Exposure '}${signed(e)}`);
  if (s) out.push(`${short ? 'Sharp ' : 'Sharpen '}${signed(s)}`);
  if (cfg.look.off) out.push('As filmed'); else if (cfg.look.preset !== 'natural') out.push(NAMES[cfg.look.preset] || 'No preset');
  return out;
}
export const isClip = name => /\.(mp4|mov|m4v)$/i.test(name) && !/^(MacroCut_|\.)/.test(name);
// When a clip was filmed, from a phone's file name (20261223_180302.mp4, VID_20261223_180302.mp4), in ms; null if it doesn't say
export function filmedAt(name) {
  const m = /(20\d\d)(\d\d)(\d\d)[_-]?(\d\d)(\d\d)(\d\d)/.exec(name); if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && s < 60 ? new Date(y, mo - 1, d, h, mi, s).getTime() : null;
}
export const clock = s => { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export const about = s => (s < 90 ? 'about a minute' : s < 5400 ? `about ${Math.round(s / 60)} min` : `about ${(s / 3600).toFixed(1)} hours`);
