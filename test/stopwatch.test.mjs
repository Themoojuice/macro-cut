// The export's time buckets: exactly one runs at a time, so they add up to the total, even with callbacks
// (decoder, encoder) running while the main line waits. Fake clock, simulated interleaving.
import assert from 'node:assert';
import { Stopwatch, BUCKET_WORDS } from '../js/stopwatch.js';
let t = 0;
const now = () => t, adv = ms => { t += ms; };
const sw = new Stopwatch(now);
sw.to('setup'); adv(5);
sw.to('other'); adv(1);
// main line draws (sync), then waits for the GPU; a decoder callback and an encoder callback run during the wait
sw.sync('draw', () => adv(3));
let release;
const gpu = new Promise(r => { release = r; });
const main = sw.wait('gpuWait', gpu).then(() => { adv(2); });   // 2 ms of unlabelled main-line work after the wait → 'other'
adv(4);                                                          // nothing else running: pure waiting
sw.sync('upload', () => adv(6));                                 // decoder callback borrows the clock
adv(1);
sw.sync('mux', () => { adv(2); sw.sync('demux', () => adv(1)); adv(1); });   // nested borrowing hands back properly
adv(3);
release();
await main;
sw.sync('readback', () => adv(7));
sw.sync('wrap', () => adv(4));
adv(2);   // main line, unlabelled
const { total, ms } = sw.read();
const sum = Object.values(ms).reduce((a, b) => a + b, 0);
assert.strictEqual(total, 42, 'total ' + total);
assert.strictEqual(sum, total, `buckets ${sum} must add up to the total ${total}`);
assert.deepStrictEqual(ms, { setup: 5, other: 1 + 2 + 2, draw: 3, gpuWait: 4 + 1 + 3, upload: 6, mux: 3, demux: 1, readback: 7, wrap: 4 });
for (const k of Object.keys(ms)) assert(BUCKET_WORDS[k], 'every bucket has plain words: ' + k);
// an error thrown inside a sync section still hands the clock back
const s2 = new Stopwatch(now); s2.to('other');
try { s2.sync('encode', () => { adv(1); throw new Error('x'); }); } catch (e) { /* expected */ }
assert.strictEqual(s2.cur, 'other');
sw.add('fileReads', 2); sw.add('fileReads', 3);
assert.strictEqual(sw.read().side.fileReads, 5);
console.log('stopwatch: buckets add up to the total with callbacks interleaved; all assertions passed');
