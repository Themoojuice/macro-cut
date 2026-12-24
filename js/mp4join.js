// Put finished MP4s end to end without making them again: only the index is rebuilt, the video and sound data are used as
// they are (as slices of the files, so nothing big is read into memory). For files made by js/engine.js with the same size,
// frame rate and codec. Works on Blobs; no DOM.
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const name = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const read = async (f, a, b) => new Uint8Array(await f.slice(a, b).arrayBuffer());

function* boxes(b, from, to) {
  for (let o = from; o + 8 <= to;) { let n = u32(b, o), h = 8; if (n === 1) { n = u64(b, o + 8); h = 16; } else if (n === 0) n = to - o; if (n < h) return; yield { type: name(b, o + 4), at: o, body: o + h, end: Math.min(to, o + n) }; o += n; }
}
const kid = (b, p, ...path) => { for (const t of path) { let f = null; for (const x of boxes(b, p.body, p.end)) if (x.type === t) { f = x; break; } if (!f) return null; p = f; } return p; };
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// One track's samples: { offset, size, dur, cto, key }, and its description
function track(b, trak) {
  const mdia = kid(b, trak, 'mdia'), stbl = kid(b, mdia, 'minf', 'stbl'), hd = kid(b, mdia, 'mdhd'), type = name(b, kid(b, mdia, 'hdlr').body + 8);
  const scale = u32(b, hd.body + (b[hd.body] === 1 ? 20 : 12)), t = n => { const x = kid(b, stbl, n); return x && x.body; };
  const zs = t('stsz'), n = u32(b, zs + 8), fixed = u32(b, zs + 4), S = Array.from({ length: n }, (_, i) => ({ offset: 0, size: fixed || u32(b, zs + 12 + 4 * i), dur: 0, cto: 0, key: true }));
  for (const [box, k] of [['stts', 'dur'], ['ctts', 'cto']]) { const o = t(box); if (o == null) continue; let i = 0; for (let e = 0; e < u32(b, o + 4); e++) for (let c = u32(b, o + 8 + 8 * e), v = u32(b, o + 12 + 8 * e) | 0; c > 0 && i < n; c--) S[i++][k] = v; }
  const ss = t('stss'); if (ss != null) { for (const s of S) s.key = false; for (let e = 0; e < u32(b, ss + 4); e++) S[u32(b, ss + 8 + 4 * e) - 1].key = true; }
  const co = t('stco'), c64 = t('co64'), at = co ?? c64, nc = u32(b, at + 4), sc = t('stsc'), ne = u32(b, sc + 4);
  for (let c = 0, e = 0, i = 0; c < nc; c++) {
    while (e + 1 < ne && u32(b, sc + 8 + 12 * (e + 1)) <= c + 1) e++;
    let o = co != null ? u32(b, at + 8 + 4 * c) : u64(b, at + 8 + 8 * c);
    for (let k = u32(b, sc + 12 + 12 * e); k > 0 && i < n; k--, i++) { S[i].offset = o; o += S[i].size; }
  }
  const sd = t('stsd'), entry = b.slice(sd + 8, sd + 8 + u32(b, sd + 8));
  return { type, scale, S, entry, tkhd: b.slice(kid(b, trak, 'tkhd').body, kid(b, trak, 'tkhd').end) };
}
export async function readIndex(file) {
  for (let o = 0; o + 8 <= file.size;) {
    const h = await read(file, o, o + 16); let n = u32(h, 0); if (n === 1) n = u64(h, 8); else if (n === 0) n = file.size - o; if (n < 8) break;
    if (name(h, 4) === 'moov') { const b = await read(file, o, o + n), T = [...boxes(b, 8, b.length)].filter(x => x.type === 'trak').map(x => track(b, x)); return { video: T.find(t => t.type === 'vide'), audio: T.find(t => t.type === 'soun') || null }; }
    o += n;
  }
  throw new Error('no index in this video');
}
// The decoder settings inside a video description (avcC / hvcC): their parameter sets, each with a 4-byte length in front
function paramSets(entry) {
  const out = []; let hv = false, at = -1;
  for (const x of boxes(entry, 86, entry.length)) if (x.type === 'avcC' || x.type === 'hvcC') { at = x.body; hv = x.type === 'hvcC'; }
  if (at < 0) return null;
  const add = (o, n) => out.push(0, 0, n >> 8, n & 255, ...entry.subarray(o, o + n));
  if (hv) { let o = at + 23; for (let a = entry[at + 22]; a > 0; a--) { let c = (entry[o + 1] << 8) | entry[o + 2]; o += 3; for (; c > 0; c--) { const n = (entry[o] << 8) | entry[o + 1]; add(o + 2, n); o += 2 + n; } } }
  else { let o = at + 6; for (const c of [entry[at + 5] & 31, null]) { const m = c ?? entry[o++]; for (let i = 0; i < m; i++) { const n = (entry[o] << 8) | entry[o + 1]; add(o + 2, n); o += 2 + n; } } }
  return Uint8Array.from(out);
}
// one frame of silence, by sound codec and channels (AAC-LC raw frames, 1024 samples; Opus, 20 ms)
const HUSH = { mp4a: { 1: [0x00, 0xc8, 0x00, 0x80, 0x23, 0x80], 2: [0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80] }, Opus: { 1: [0xf8, 0xff, 0xfe], 2: [0xfc, 0xff, 0xfe] } };

const cat = a => { let n = 0; for (const x of a) n += x.length; const o = new Uint8Array(n); n = 0; for (const x of a) { o.set(x, n); n += x.length; } return o; };
const b32 = (...v) => { const o = new Uint8Array(4 * v.length), d = new DataView(o.buffer); v.forEach((x, i) => d.setUint32(4 * i, x >>> 0)); return o; };
const box = (t, ...parts) => { const c = cat(parts); return cat([b32(c.length + 8), Uint8Array.from(t, x => x.charCodeAt(0)), c]); };
const runs = v => { const o = []; for (const x of v) { const l = o[o.length - 1]; if (l && l[1] === x) l[0]++; else o.push([1, x]); } return o; };
const table = (t, rows) => { const k = rows.length ? rows[0].length : 0, o = new Uint8Array(4 * k * rows.length), d = new DataView(o.buffer); rows.forEach((r, i) => r.forEach((v, j) => d.setUint32(4 * (i * k + j), v >>> 0))); return box(t, b32(0, rows.length), o); };

// files: Blobs in order. Returns { blob, starts (seconds), secs, silent: [indexes of files whose sound was left out or missing] }
export async function joinMP4(files) {
  const idx = []; for (const f of files) idx.push(await readIndex(f));
  const V0 = idx[0].video, sizeOf = t => t.tkhd.slice(-8), scale = V0.scale;
  for (const [i, x] of idx.entries()) { if (!x.video || !x.video.S.length) throw new Error(`video ${i + 1} is empty`); if (!eq(sizeOf(x.video), sizeOf(V0)) || name(x.video.entry, 4) !== name(V0.entry, 4)) throw new Error('the videos differ in size or kind'); }
  // the same encoder nearly always describes its videos the same way; if not, each clip carries its own settings in its key frames
  const mixed = idx.some(x => !eq(x.video.entry, V0.entry)), A0 = (idx.find(x => x.audio && x.audio.S.length) || {}).audio, silent = [], starts = [];
  const vid = [], aud = [], data = [], groups = { v: [], a: [] }; let pos = 0, vt = 0, at = 0;
  const kind = A0 && name(A0.entry, 4), nch = A0 && ((A0.entry[24] << 8) | A0.entry[25]), hush = A0 && HUSH[kind] && HUSH[kind][nch] ? Uint8Array.from(HUSH[kind][nch]) : null, per = A0 && (A0.S[Math.min(1, A0.S.length - 1)].dur || 1024);
  const put = (blob, size) => { const o = pos; data.push(blob); pos += size; return o; };
  for (const [i, x] of idx.entries()) {
    const f = files[i], S = x.video.S, ps = mixed ? paramSets(x.video.entry) : null, from = vt; starts.push(vt / scale);
    // a run of samples lying next to each other in the file is taken in one slice
    const add = (T, list, g) => { for (let a = 0; a < list.length;) { let b = a + 1, n = list[a].size; while (b < list.length && list[b].offset === list[b - 1].offset + list[b - 1].size && !list[b].cut) n += list[b++].size; g.push({ off: put(f.slice(list[a].offset, list[a].offset + n), n), n: b - a }); a = b; } };
    if (ps) for (const s of S) { if (s.key) { groups.v.push({ off: put(ps, ps.length), n: 1 }); put(f.slice(s.offset, s.offset + s.size), s.size); s.size += ps.length; } else add(null, [s], groups.v); }
    else add(null, S, groups.v);
    const r = scale / x.video.scale; for (const s of S) { vid.push({ size: s.size, dur: Math.round(s.dur * r), cto: Math.round(s.cto * r), key: s.key }); vt += Math.round(s.dur * r); }
    if (!A0) continue;
    // the sound keeps step with the picture: silence where a clip has none (or a different kind), nothing past its end
    const toA = A0.scale / scale, begin = from * toA, end = vt * toA, same = x.audio && x.audio.S.length && eq(x.audio.entry.slice(0, 28), A0.entry.slice(0, 28)) && x.audio.scale === A0.scale;
    const quiet = upTo => { while (at + per * 0.5 < upTo) { if (hush) { groups.a.push({ off: put(hush, hush.length), n: 1 }); aud.push({ size: hush.length, dur: per }); } else if (aud.length) aud[aud.length - 1].dur += per; else return; at += per; } };
    quiet(begin);
    if (!same) { silent.push(i); quiet(end); continue; }
    const keep = []; for (const s of x.audio.S) { if (at + s.dur * 0.5 > end) break; keep.push(s); aud.push({ size: s.size, dur: s.dur }); at += s.dur; }
    add(null, keep, groups.a); if (i + 1 < files.length) quiet(end);
  }
  const ms = Math.round(vt / scale * 1000);
  const trak = (T, id, list, g, scl, base) => {
    const dur = list.reduce((s, x) => s + x.dur, 0), tk = T.tkhd.slice(), dv = new DataView(tk.buffer);
    if (tk[0] === 1) { dv.setUint32(20, id); dv.setUint32(28, 0); dv.setUint32(32, ms); } else { dv.setUint32(12, id); dv.setUint32(20, ms); }
    const isV = T === V0, sizes = b32(0, 0, list.length, ...[]), sz = new Uint8Array(4 * list.length), sd = new DataView(sz.buffer); list.forEach((x, i) => sd.setUint32(4 * i, x.size));
    const co = new Uint8Array(8 * g.length), cd = new DataView(co.buffer); g.forEach((x, i) => { const o = base + x.off; cd.setUint32(8 * i, Math.floor(o / 4294967296)); cd.setUint32(8 * i + 4, o >>> 0); });
    const sc = []; g.forEach((x, i) => { if (!sc.length || sc[sc.length - 1][1] !== x.n) sc.push([i + 1, x.n, 1]); });
    const keys = isV && list.some(x => !x.key) ? [table('stss', list.map((x, i) => (x.key ? [i + 1] : null)).filter(Boolean))] : [];
    const ctts = isV && list.some(x => x.cto) ? [table('ctts', runs(list.map(x => x.cto)))] : [];
    const stbl = box('stbl', box('stsd', b32(0, 1), T.entry), table('stts', runs(list.map(x => x.dur))), ...ctts, ...keys, table('stsc', sc), box('stsz', sizes, sz), box('co64', b32(0, g.length), co));
    const hdlr = box('hdlr', b32(0, 0), Uint8Array.from(isV ? 'vide' : 'soun', c => c.charCodeAt(0)), b32(0, 0, 0), new Uint8Array(1));
    return box('trak', box('tkhd', tk), box('mdia', box('mdhd', b32(0, 0, 0, scl, dur, 0x55c40000)), hdlr, box('minf', isV ? box('vmhd', b32(1, 0, 0)) : box('smhd', b32(0, 0)), box('dinf', box('dref', b32(0, 1), box('url ', b32(1)))), stbl)));
  };
  const make = base => box('moov', box('mvhd', b32(0, 0, 0, 1000, ms, 0x10000, 0x01000000, 0, 0, 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000, 0, 0, 0, 0, 0, 0, 3)), trak(V0, 1, vid, groups.v, scale, base), ...(A0 ? [trak(A0, 2, aud, groups.a, A0.scale, base)] : []));
  const ftyp = box('ftyp', Uint8Array.from('isom', c => c.charCodeAt(0)), b32(512), Uint8Array.from('isomiso2avc1mp41', c => c.charCodeAt(0)));
  const head = ftyp.length + make(0).length + 16, big = b32(1, 0x6d646174, Math.floor((pos + 16) / 4294967296), (pos + 16) >>> 0);
  return { blob: new Blob([ftyp, make(head), big, ...data], { type: 'video/mp4' }), starts, secs: vt / scale, silent, mixed };
}
