// HEVC files from MacroCut are well formed: a real HEVC stream (made by x265, so no phone is needed) is split into
// what WebCodecs' HEVC encoder hands over (hvcC description + length-prefixed frames, key flags, timestamps) and
// written through MacroCut's own muxer with the engine's settings. The file must decode frame-for-frame like the
// source, tagged hvc1 (what Apple, Samsung Gallery and YouTube expect), with its colour box.
// Usage: node test/hevc_mux.mjs src.mp4 out.mp4   (src: HEVC in MP4, e.g. ffmpeg -c:v libx265 -tag:v hvc1)
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Mp4Muxer = require('../vendor/mp4-muxer.js');
const MP4Box = require('../vendor/mp4box.all.min.js');

const [src, out] = process.argv.slice(2);
const buf = fs.readFileSync(src);
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); ab.fileStart = 0;
const mp4 = MP4Box.createFile();
const info = await new Promise((res, rej) => { mp4.onReady = res; mp4.onError = rej; mp4.appendBuffer(ab); mp4.flush(); });
const vt = info.videoTracks[0];
const trak = mp4.getTrackById(vt.id);
const entry = trak.mdia.minf.stbl.stsd.entries[0];
const box = entry.hvcC;
// the HEVCDecoderConfigurationRecord, as WebCodecs gives it in decoderConfig.description
const ds = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
box.write(ds);
const description = new Uint8Array(ds.buffer, 8, ds.byteLength - 8);   // drop the box header (size + 'hvcC')
const samples = await new Promise(res => {
  const all = [];
  mp4.onSamples = (id, user, s) => { all.push(...s); if (all.length >= vt.nb_samples) res(all); };
  mp4.setExtractionOptions(vt.id, null, { nbSamples: vt.nb_samples }); mp4.start();
});
const fps = Math.round(vt.nb_samples / (vt.duration / vt.timescale));
const chunks = [];
const muxer = new Mp4Muxer.Muxer({
  target: new Mp4Muxer.StreamTarget({ onData: (data, pos) => chunks.push({ data: data.slice(), pos }) }),
  video: { codec: 'hevc', width: vt.video.width, height: vt.video.height, frameRate: fps },
  fastStart: { expectedVideoChunks: samples.length },
  firstTimestampBehavior: 'cross-track-offset',
});
const meta = { decoderConfig: { codec: 'hvc1.1.6.L120.90', description, colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } } };
// encoders hand frames over in decode order, each stamped with its presentation time
samples.sort((a, b) => a.dts - b.dts);
samples.forEach((s, i) => {
  const us = t => Math.round(t * 1e6 / s.timescale);
  muxer.addVideoChunkRaw(new Uint8Array(s.data), s.is_sync ? 'key' : 'delta', us(s.cts), us(s.duration), i === 0 ? meta : undefined);
});
muxer.finalize();
const size = chunks.reduce((m, c) => Math.max(m, c.pos + c.data.length), 0);
const file = new Uint8Array(size);
for (const c of chunks) file.set(c.data, c.pos);
fs.writeFileSync(out, file);
console.log(JSON.stringify({ frames: samples.length, fps, keyframes: samples.filter(s => s.is_sync).length, reordered: samples.some(s => s.cts !== s.dts), bytes: size }));
