// Demuxing (mp4box.js) + WebCodecs decode helpers.
/* global MP4Box, DataStream */

function boxDescription(entry) {
  const box = entry.avcC || entry.hvcC || entry.av1C || entry.vpcC;
  if (!box) return undefined;
  const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
  box.write(stream);
  return new Uint8Array(stream.buffer, 8); // strip box header
}

function audioDescription(entry) {
  try {
    const d = entry.esds.esd.descs[0].descs[0];
    if (d && d.data) return new Uint8Array(d.data);
  } catch (e) { /* no esds */ }
  return undefined;
}

// HDR handling per frame source. If the browser already knows the frame is HDR it colour-manages the
// upload itself (0). If the container says HDR but the browser doesn't, it uploads the HDR signal as if it
// were ordinary BT.709 video (washed out), and the shader undoes that and converts properly (1 = HLG, 2 = PQ).
export function hdrMode(clip, cs) {
  const t = cs && cs.transfer;
  if (t === 'hlg' || t === 'pq' || t === 'smpte2084' || t === 'arib-std-b67') return 0;
  return clip.hdr === 'hlg' ? 1 : clip.hdr === 'pq' ? 2 : 0;
}

// Clockwise display rotation (0/90/180/270) from a tkhd matrix (16.16 fixed point).
export function matrixRotation(m) {
  if (!m || m.length < 5) return 0;
  const deg = Math.atan2(m[1], m[0]) * 180 / Math.PI;
  return ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
}

// Sliding-window reader: sequential decode only ever holds ~16 MB of the file in memory.
// Reject if a promise takes too long, so nothing on the load path can hang silently.
export function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })]).finally(() => clearTimeout(t));
}

// A clock that stops while MacroCut is off screen. The phone pauses or slows a page you've switched away from;
// that pause must not count as "the decoder/encoder stopped responding" and kill a long export.
let hiddenSince = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? performance.now() : null, hiddenTotal = 0;
export let wasHidden = false;   // set if the page has been off screen since the last reset
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { if (hiddenSince == null) hiddenSince = performance.now(); wasHidden = true; }
  else if (hiddenSince != null) { hiddenTotal += performance.now() - hiddenSince; hiddenSince = null; }
});
export function resetHidden() { wasHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'; }
export function activeNow() { return performance.now() - hiddenTotal - (hiddenSince != null ? performance.now() - hiddenSince : 0); }
// withTimeout, but time spent off screen doesn't count.
export function activeTimeout(p, ms, what) {
  let t, done = false;
  const start = activeNow();
  return Promise.race([p, new Promise((_, rej) => {
    const check = () => { if (done) return; const left = ms - (activeNow() - start); if (left <= 0) rej(new Error(`${what} timed out`)); else t = setTimeout(check, Math.min(left, 1000)); };
    t = setTimeout(check, Math.min(ms, 1000));
  })]).finally(() => { done = true; clearTimeout(t); });
}

export class WindowReader {
  // fallback: the file as picked. If our working copy for an export disappears (the browser may clear private
  // storage under space pressure), carry on reading the clip itself instead of failing a long export.
  constructor(file, win = 16 << 20, fallback = null) { this.file = file; this.win = win; this.start = 0; this.buf = null; this.fallback = fallback; this.stats = { reads: 0, ms: 0, bytes: 0 }; }
  async read(off, len) {
    if (!this.buf || off < this.start || off + len > this.start + this.buf.length) {
      const end = Math.min(this.file.size, off + Math.max(this.win, len)), r0 = performance.now();
      let data;
      try { data = await this.file.slice(off, end).arrayBuffer(); }
      catch (e) {
        const fb = this.fallback;
        if (!fb || fb === this.file || fb.size !== this.file.size || !/NotFound|NotReadable/.test(e.name)) throw e;
        console.warn('working copy unreadable, reading the original file instead', e.name);
        this.file = fb; this.fallback = null;
        data = await this.file.slice(off, end).arrayBuffer();
      }
      this.buf = new Uint8Array(data);
      this.start = off;
      this.stats.reads++; this.stats.ms += performance.now() - r0; this.stats.bytes += data.byteLength;
    }
    return this.buf.subarray(off - this.start, off - this.start + len);
  }
}

async function bytes(file, off, len) { return new Uint8Array(await file.slice(off, off + len).arrayBuffer()); }

// Walk top-level boxes; return ftyp + moov bytes only (sample data stays on disk).
async function readHeader(file) {
  let off = 0, ftyp = null, moov = null, frag = false;
  while (off + 8 <= file.size) {
    const h = await bytes(file, off, 16), dv = new DataView(h.buffer);
    let size = dv.getUint32(0); const type = String.fromCharCode(h[4], h[5], h[6], h[7]);
    if (size === 1) size = Number(dv.getBigUint64(8)); else if (size === 0) size = file.size - off;
    if (size < 8) break;
    if (type === 'ftyp') ftyp = await bytes(file, off, size);
    else if (type === 'moov') moov = await bytes(file, off, size);
    else if (type === 'moof') frag = true;
    off += size;
  }
  if (!moov) throw new Error(frag ? 'Fragmented MP4 is not supported yet.' : 'Not an MP4/MOV file I can read (no movie header found).');
  const out = new Uint8Array((ftyp ? ftyp.length : 0) + moov.length);
  if (ftyp) out.set(ftyp, 0);
  out.set(moov, ftyp ? ftyp.length : 0);
  return out.buffer;
}

export async function openClip(file, onStatus = () => {}) {
  onStatus('Reading header…');
  const buf = await readHeader(file);
  onStatus('Parsing container…');
  const mp4 = MP4Box.createFile();
  const info = await new Promise((resolve, reject) => {
    mp4.onError = e => reject(new Error('Container error: ' + e));
    mp4.onReady = resolve;
    buf.fileStart = 0;
    mp4.appendBuffer(buf);
    mp4.flush();
    setTimeout(() => reject(new Error('Not an MP4/MOV file I can read (no movie header found).')), 50);
  });
  const vt = info.videoTracks && info.videoTracks[0];
  if (!vt) throw new Error('No video track in this file.');
  const vtrak = mp4.getTrackById(vt.id);
  const entry = vtrak.mdia.minf.stbl.stsd.entries[0];
  const codec = vt.codec;
  const vsamples = vtrak.samples;
  if (!vsamples || !vsamples.length) throw new Error('Video track has no samples (fragmented MP4 not supported yet).');
  const ts = vt.timescale;
  let minCts = Infinity;
  for (const s of vsamples) if (s.cts < minCts) minCts = s.cts;
  const toUs = c => Math.round((c - minCts) * 1e6 / ts);
  const samples = vsamples.map((s, i) => ({ i, offset: s.offset, size: s.size, ts: toUs(s.cts), dur: Math.round(s.duration * 1e6 / ts), key: !!s.is_sync }));
  const pts = samples.map(s => s.ts).sort((a, b) => a - b);
  const times = Float64Array.from(pts, t => t / 1e6);
  const desc = /^(avc|hvc|hev|av01)/.test(codec) ? boxDescription(entry) : undefined;
  const decoderConfig = { codec, codedWidth: entry.width, codedHeight: entry.height };
  if (desc) decoderConfig.description = desc;
  const rotation = matrixRotation(vt.matrix);
  // HDR transfer from the container's colour box (nclx): 18 = HLG, 16 = PQ
  const colr = entry.colr || (entry.boxes || []).find(b => b.type === 'colr');
  const trc = colr && colr.colour_type === 'nclx' ? colr.transfer_characteristics : null;
  const hdr = trc === 18 ? 'hlg' : trc === 16 ? 'pq' : null;
  const codedW = entry.width, codedH = entry.height;
  const dispW = rotation % 180 ? codedH : codedW, dispH = rotation % 180 ? codedW : codedH;

  onStatus('Checking this phone can decode it…');
  let support;
  try { support = await withTimeout(VideoDecoder.isConfigSupported(decoderConfig), 8000, 'decoder check'); }
  catch (e) { support = { supported: false, why: e.message }; }
  if (!support.supported) {
    if (support.why && /timed out/.test(support.why)) throw new Error('The phone\'s video decoder didn\'t respond. Close other apps or tabs that are playing video, then try again.');
    throw new Error(`This browser can't decode this video format (${codec.split('.')[0]}). In Camera settings, turn off "High efficiency video" and record again.`);
  }

  // fps estimate (median frame interval)
  const iv = []; for (let i = 1; i < times.length; i++) iv.push(times[i] - times[i - 1]);
  iv.sort((a, b) => a - b);
  const fps = iv.length ? 1 / iv[iv.length >> 1] : 30;

  let audio = null;
  const at = info.audioTracks && info.audioTracks[0];
  if (at && /^mp4a/.test(at.codec)) {
    const atrak = mp4.getTrackById(at.id), aentry = atrak.mdia.minf.stbl.stsd.entries[0];
    const ats = at.timescale;
    audio = {
      codec: at.codec,
      sampleRate: at.audio.sample_rate,
      channels: at.audio.channel_count,
      description: audioDescription(aentry),
      samples: atrak.samples.map(s => ({ offset: s.offset, size: s.size, ts: Math.round(s.cts * 1e6 / ats), dur: Math.round(s.duration * 1e6 / ats) })),
    };
  }
  const duration = times[times.length - 1] + (iv.length ? iv[iv.length >> 1] : 1 / 30);
  return {
    file, reader: new WindowReader(file), codec, decoderConfig, samples, times, fps, rotation, hdr,
    codedW, codedH, dispW, dispH, duration, audio,
    name: file.name,
  };
}

export async function chunkFor(clip, s, reader = clip.reader) {
  return new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: s.ts, duration: s.dur, data: await reader.read(s.offset, s.size) });
}

// Resolves once MacroCut is on screen again (at once if it is), or when the signal aborts.
export function whenVisible(signal) {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return Promise.resolve();
  return new Promise(res => {
    const done = () => { document.removeEventListener('visibilitychange', on); if (signal) signal.removeEventListener('abort', done); res(); };
    const on = () => { if (document.visibilityState !== 'hidden') done(); };
    document.addEventListener('visibilitychange', on);
    if (signal) { if (signal.aborted) return done(); signal.addEventListener('abort', done); }
  });
}
// The browser takes video hardware back from a page that has been off screen ("Codec reclaimed due to
// inactivity", a QuotaExceededError). That, or a decoder that stopped answering, can be recovered from.
export const reclaimed = e => !!e && (e.name === 'QuotaExceededError' || /reclaim/i.test(e.message || ''));

/**
 * Decode frames in presentation order between [fromUs, toUs]. onFrame(frame) may be async and MUST close the frame.
 * Frames outside the range are closed automatically. Returns when done or aborted (signal.aborted).
 * The decoder is kept supplied the whole time: while onFrame works on one frame (drawing, encoding), the next
 * ones are already being read from the file and decoded.
 * If the decoder is taken away (the phone reclaims it while MacroCut is off screen) or stops answering, a new one
 * is started from the key frame before the next frame still needed, once MacroCut is back on screen, and the frames
 * already handed over are skipped: onFrame sees every frame once, in order. rebuilds: how many times in a row
 * without progress (0 = fail at once, e.g. when just opening a clip).
 */
// clock (optional, a Stopwatch): the decoder feeding counts as 'demux'; file reads are added to its side figures.
// Bytes of the clip an export of source times [fromS, toS] reads: video from the key frame before fromS to the key
// frame after toS (as decodeRange does), sound a second either side, plus one read window (16 MB) at the end so no
// read straddles the end of a copy of just these bytes.
export function bytesNeeded(clip, fromS, toS) {
  const S = clip.samples, fromUs = fromS * 1e6, toUs = toS * 1e6;
  let k = 0; for (let i = 0; i < S.length; i++) if (S[i].key && S[i].ts <= fromUs) k = i;
  let e = S.length - 1; for (let i = k; i < S.length; i++) if (S[i].key && S[i].ts > toUs) { e = i - 1; break; }
  let lo = Infinity, hi = 0;
  for (let i = k; i <= e; i++) { lo = Math.min(lo, S[i].offset); hi = Math.max(hi, S[i].offset + S[i].size); }
  if (clip.audio) for (const s of clip.audio.samples) if (s.ts >= fromUs - 1e6 && s.ts <= toUs + 1e6) { lo = Math.min(lo, s.offset); hi = Math.max(hi, s.offset + s.size); }
  if (!isFinite(lo)) return { start: 0, end: clip.file.size };
  return { start: lo, end: Math.min(clip.file.size, hi + (16 << 20)) };
}
export async function decodeRange(clip, { fromUs = 0, toUs = Infinity, onFrame, signal, maxQueue = 3, stallMs = 15000, rebuilds = 3, onRebuild = null, clock = null }) {
  const S = clip.samples;
  // decode-order start: last keyframe whose ts <= t (search decode order)
  const keyBefore = t => { let k = 0; for (let i = 0; i < S.length; i++) if (S[i].key && S[i].ts <= t) k = i; return k; };
  const start = keyBefore(fromUs);
  // decode-order end: include samples until we're past toUs by a margin (B-frame reordering)
  let end = S.length - 1;
  for (let i = start; i < S.length; i++) { if (S[i].key && S[i].ts > toUs) { end = i - 1; break; } }
  const pending = [];
  let err = null, wake = null, lastProgress = activeNow();
  const aborted = () => !!(signal && signal.aborted);
  const poke = () => { lastProgress = activeNow(); if (wake) { const w = wake; wake = null; w(); } };
  let i = start, flushed = false, feeding = false, dec = null, gen = 0;
  let handed = -Infinity, failsInRow = 0, rebuilt = 0;   // last timestamp given to onFrame; rebuilds without progress
  // A hardware decoder that is busy elsewhere (e.g. the preview) can accept work and never answer.
  const stalled = () => activeNow() - lastProgress > stallMs;
  const reader = new WindowReader(clip.file, undefined, clip.original); // own window: decodes may run alongside each other
  // Feed while there is room: a few chunks queued in the decoder, and not too many finished frames waiting for us
  // (a phone decoder has only a few frame slots). Runs whenever the decoder takes a chunk, so it never sits idle
  // while we are busy with a frame.
  const canFeed = () => i <= end && !err && !aborted() && dec.state === 'configured' && dec.decodeQueueSize < 4 && pending.length < maxQueue;
  let readErr = null;
  const feed = async () => {
    if (feeding) return;
    feeding = true;
    const g = gen;
    try {
      while (canFeed() && g === gen) {
        const smp = S[i++], data = await reader.read(smp.offset, smp.size);
        if (g !== gen) break;
        const put = () => { if (dec.state === 'configured') dec.decode(new EncodedVideoChunk({ type: smp.key ? 'key' : 'delta', timestamp: smp.ts, duration: smp.dur, data })); };
        if (clock) clock.sync('demux', put); else put();
        lastProgress = Math.max(lastProgress, activeNow() - stallMs / 2);
      }
    } catch (e) { if (g === gen && !err) { err = e; readErr = e; } poke(); }   // the file couldn't be read: no new decoder will fix that
    finally { feeding = false; }
  };
  const open = () => {
    const g = ++gen;
    dec = new VideoDecoder({
      output: f => { if (g !== gen) { f.close(); return; } pending.push(f); poke(); },
      error: e => { if (g !== gen) return; if (!err) err = e; poke(); },
    });
    dec.addEventListener('dequeue', () => { if (g === gen) { poke(); feed(); } });
    dec.configure(clip.decoderConfig);
    lastProgress = activeNow();
  };
  // a new decoder from the key frame before the next frame still to hand over
  const rebuild = async why => {
    if (aborted() || readErr || failsInRow >= rebuilds) return false;
    failsInRow++; rebuilt++;
    const old = dec; gen++;
    for (const f of pending.splice(0)) f.close();
    try { if (old && old.state !== 'closed') old.close(); } catch (e) { /* already gone */ }
    console.warn(`video decoder ${why}; starting a new one (${rebuilt})`);
    if (onRebuild) try { onRebuild(why); } catch (e) { /* only a notice */ }
    await whenVisible(signal);   // off screen, a new decoder would just be taken away again
    if (aborted()) return true;
    err = null; flushed = false;
    while (feeding) await new Promise(r => setTimeout(r, 5));   // the old feeder stops at its next chunk
    i = handed === -Infinity ? start : Math.max(start, keyBefore(handed));
    open();
    return true;
  };
  const drain = async () => {
    while (pending.length && !err) {   // the decoder failed: stop here, a new one will redo what's left
      const f = pending.shift();
      feed();
      if (aborted()) { f.close(); continue; }
      if (f.timestamp < fromUs || f.timestamp > toUs || f.timestamp <= handed) { f.close(); continue; }
      handed = f.timestamp; failsInRow = 0;
      await onFrame(f);
    }
  };
  open();
  try {
    while (true) {
      if (err) { if (await rebuild(reclaimed(err) ? 'was taken back by the phone' : `failed (${err.message || err.name})`)) continue; throw err; }
      if (aborted()) break;
      if (pending.length) { await drain(); lastProgress = activeNow(); continue; }
      if (i <= end || feeding) {
        feed();
        if (stalled()) { if (await rebuild('stopped responding')) continue; throw new Error('The video decoder stopped responding'); }
        await new Promise(r => { wake = r; setTimeout(r, 30); });
        continue;
      }
      if (!flushed) {
        // Ask for the last frames, and keep taking them while it finishes: a phone decoder has only a few
        // frame slots, so waiting for the flush without emptying them deadlocks at 100%.
        flushed = true;
        let fin = false, ferr = null;
        const g = gen;
        dec.flush().then(() => { fin = true; poke(); }, e => { ferr = e; fin = true; poke(); });
        lastProgress = activeNow();
        while (!fin) {
          if (err) break;
          if (aborted()) break;
          if (pending.length) { await drain(); lastProgress = activeNow(); continue; }
          if (stalled()) { console.warn('decoder flush never finished; using the frames we have'); break; }
          await new Promise(r => { wake = r; setTimeout(r, 30); });
        }
        if (err || g !== gen) continue;   // taken away while finishing: handled at the top (a new decoder for what's left)
        if (ferr && !aborted() && dec.state !== 'closed') console.warn('decoder flush failed; using the frames we have', ferr);
        continue;
      }
      break;
    }
    await drain();
  } finally {
    gen++;
    for (const f of pending) f.close();
    if (dec && dec.state !== 'closed') dec.close();
    if (clock) { clock.add('fileReads', reader.stats.reads); clock.add('fileReadMs', reader.stats.ms); clock.add('fileReadMB', reader.stats.bytes / 1e6); }
  }
  if (err) throw err;
  return { rebuilt };
}
