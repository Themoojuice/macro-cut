// How much the exposure moves in a video, measured from a fresh decode (ffmpeg, 640×360) with the app's own maths
// (tracker + BandProbe + js/expo.js). usage: node test/swing.mjs video.mp4 → JSON (stops)
import { spawn } from 'child_process';
import { MotionTracker } from '../js/core.js';
import { BandProbe } from '../js/band.js';
import { EV_N, PER_STOP, exposureSwing, fitExposure } from '../js/expo.js';
const w = 640, h = 360, N = w * h, ff = spawn('ffmpeg', ['-v', 'error', '-i', process.argv[2], '-vf', `scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-']);
const tr = new MotionTracker(w, h, {}), pr = new BandProbe(w, h, 0), all = []; let buf = Buffer.alloc(0);
ff.stdout.on('data', d => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= N) { const px = new Uint8Array(buf.subarray(0, N)); buf = buf.subarray(N); const r = tr.push(Float32Array.from(px)); all.push(...pr.push(px, r.C, r.ok).ev); }
});
ff.stdout.on('end', () => { const { E } = fitExposure(Float32Array.from(all)), n = all.length / EV_N; console.log(JSON.stringify({ frames: n, ...exposureSwing(E, Array.from(E, (_, k) => k / 30)), end: E[n - 1] / PER_STOP })); });
