// How much a video's brightness changes on the same bits of the scene, measured independently of the app's own analysis
// frames (ffmpeg decode at 640×360, tracker + BandProbe.exposureStep). usage: node test/swing.mjs video.mp4 → JSON
import { spawn } from 'child_process';
import { MotionTracker } from '../js/core.js';
import { BandProbe } from '../js/band.js';
import { exposureSwing, exposureTrack } from '../js/light.js';
const w = 640, h = 360, N = w * h, ff = spawn('ffmpeg', ['-v', 'error', '-i', process.argv[2], '-vf', `scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-']);
const tr = new MotionTracker(w, h, {}), pr = new BandProbe(w, h, 0), ev = [], sh = []; let buf = Buffer.alloc(0);
ff.stdout.on('data', d => { buf = Buffer.concat([buf, d]); while (buf.length >= N) { const g = Float32Array.from(buf.subarray(0, N)), px = new Uint8Array(buf.subarray(0, N)); buf = buf.subarray(N); const r = tr.push(g), b = pr.push(px, r.C, r.ok); ev.push(b.ev[0]); sh.push(b.ev[1]); } });
ff.stdout.on('end', () => { const E = exposureTrack(ev, sh); console.log(JSON.stringify({ frames: ev.length, ...exposureSwing(E, E.map((_, k) => k / 30)), end: E[E.length - 1] })); });
