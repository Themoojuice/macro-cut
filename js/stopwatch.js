// Where an export's time goes. Exactly one bucket runs at any moment, so the buckets always add up to the whole
// time (nothing hides between them). The export's main line (the loop that draws and encodes, in order) moves
// between buckets and waits in them; callbacks that run while it waits (decoder, encoder, file reads) borrow
// the clock only for their synchronous work and hand it back to whatever the main line was doing.
export class Stopwatch {
  constructor(now = () => performance.now()) {
    this.now = now; this.ms = Object.create(null); this.side = Object.create(null);
    this.cur = 'other'; this.at = now(); this.t0 = this.at;
  }
  // switch to bucket b; returns the bucket that was running
  to(b) {
    const n = this.now(), p = this.cur;
    this.ms[p] = (this.ms[p] || 0) + (n - this.at);
    this.at = n; this.cur = b;
    return p;
  }
  // run synchronous fn in bucket b (callbacks and the main line alike)
  sync(b, fn) { const p = this.to(b); try { return fn(); } finally { this.to(p); } }
  // main line only: wait for promise p in bucket b (callbacks that run meanwhile borrow the clock and give it back)
  async wait(b, p) { const prev = this.to(b); try { return await p; } finally { this.to(prev); } }
  // extra figures that are not part of the 100% (e.g. time spent reading the file while the main line did other things)
  add(name, v = 1) { this.side[name] = (this.side[name] || 0) + v; }
  // totals so far; buckets sum to total
  read() {
    this.to(this.cur);
    const total = this.at - this.t0, ms = {};
    for (const [k, v] of Object.entries(this.ms)) if (v > 0) ms[k] = v;
    return { total, ms, side: { ...this.side } };
  }
}

// Plain-words names for the buckets, for the done message (order = how a frame flows).
export const BUCKET_WORDS = {
  sound: 'preparing the sound', setup: 'getting started',
  demux: 'reading the clip', decodeWait: 'waiting for the next frame of the clip', upload: 'loading frames onto the graphics chip',
  grain: 'measuring grain', motionPrep: 'measuring motion', motionWait: 'waiting for motion measurements',
  draw: 'drawing', convert: 'converting frames for the encoder', gpuWait: 'waiting for the graphics chip',
  readback: 'copying frames off the graphics chip', wrap: 'packaging frames for the encoder', canvasFrame: 'the browser copying frames',
  encodeWait: 'waiting for the video encoder', encode: 'handing frames to the encoder', mux: 'writing the file',
  page: 'updating the screen', flush: 'the encoder finishing', finish: 'finishing the file', other: 'other work',
};
