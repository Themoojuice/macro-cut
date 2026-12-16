// MacroCut bench: what reading a finished frame back from the graphics chip costs on this phone, on its own.
// Route A of the export draws each frame, packs it as I420 on the GPU, copies it into a pixel-pack buffer, and once a
// fence says the copy is done, reads the buffer into the page (getBufferSubData). On some phones that last step is
// most of the export. This times it four ways, with an I420 frame the size the export reads:
//   idle    nothing else queued: the bare cost of the read
//   busy    the next frames' GPU work queued behind it (as in a real export): does the read wait for that work?
//   sync    plain readPixels into page memory, no pack buffer
//   webgpu  the same bytes through WebGPU's asynchronous mapping, if this browser has it
// Each is the median of 6 tries, in ms, with the throughput in GB/s.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const VS = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;
// some honest GPU work, like a look pass: many reads of a big texture
const FS = `#version 300 es
precision highp float; uniform sampler2D t; out vec4 o;
void main(){ ivec2 q = ivec2(gl_FragCoord.xy); ivec2 sz = textureSize(t, 0) - 1; vec4 a = vec4(0.0);
  for (int i = -12; i <= 12; i++) a += texelFetch(t, clamp(q + ivec2(i, i / 2), ivec2(0), sz), 0);
  o = a / 25.0; }`;

export async function probeReadback(W, H) {
  const S = Math.ceil(W / 8) * 8, Q = Math.ceil(H / 4), TW = S / 4, TH = H + 2 * Q, bytes = TW * TH * 4;
  const res = { w: W, h: H, MB: Math.round(bytes / 1e5) / 10 };
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(16, 16) : Object.assign(document.createElement('canvas'), { width: 16, height: 16 });
  const gl = cv.getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: true, preserveDrawingBuffer: false });
  if (!gl) return { ...res, error: 'no WebGL2' };
  const tex = (w, h) => {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, fb, w, h };
  };
  const pack = tex(TW, TH), big1 = tex(W, H), big2 = tex(W, H);
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
  const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const pb = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb); gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  const dst = new Uint8Array(bytes);
  const fill = k => { gl.bindFramebuffer(gl.FRAMEBUFFER, pack.fb); gl.viewport(0, 0, TW, TH); gl.clearColor((k % 7) / 7, 0.5, 0.3, 1); gl.clear(gl.COLOR_BUFFER_BIT); };
  const toPB = () => { gl.bindFramebuffer(gl.FRAMEBUFFER, pack.fb); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb); gl.readPixels(0, 0, TW, TH, gl.RGBA, gl.UNSIGNED_BYTE, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); };
  const fence = () => { const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); return f; };
  const wait = async f => { const t0 = performance.now(); while (gl.clientWaitSync(f, 0, 0) === gl.TIMEOUT_EXPIRED && performance.now() - t0 < 5000) await sleep(1); gl.deleteSync(f); };
  const get = () => { const t0 = performance.now(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, bytes); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); return performance.now() - t0; };
  const load = n => {   // n big passes of GPU work, queued and flushed but not waited for
    gl.useProgram(prog); gl.activeTexture(gl.TEXTURE0);
    for (let i = 0; i < n; i++) { const [a, b] = i % 2 ? [big2, big1] : [big1, big2]; gl.bindTexture(gl.TEXTURE_2D, a.t); gl.bindFramebuffer(gl.FRAMEBUFFER, b.fb); gl.viewport(0, 0, W, H); gl.drawArrays(gl.TRIANGLES, 0, 3); }
    gl.flush();
  };
  const timeLoad = async n => { const t0 = performance.now(); load(n); await wait(fence()); return performance.now() - t0; };
  const gbps = ms => Math.round(bytes / 1e6 / ms * 100) / 100;   // MB/ms = GB/s
  const r2 = x => Math.round(x * 10) / 10;
  try {
    await timeLoad(2);   // warm up the shader and textures
    const idle = [], busy = [], sync = [], work = [];
    for (let k = 0; k < 6; k++) {
      fill(k); toPB(); await wait(fence()); await sleep(30); idle.push(get());
      fill(k + 1); toPB(); await wait(fence()); load(3); busy.push(get()); await wait(fence());
      fill(k + 2); gl.bindFramebuffer(gl.FRAMEBUFFER, pack.fb); await wait(fence());
      { const t0 = performance.now(); gl.readPixels(0, 0, TW, TH, gl.RGBA, gl.UNSIGNED_BYTE, dst); sync.push(performance.now() - t0); }
      work.push(await timeLoad(3));
    }
    Object.assign(res, {
      idleMs: r2(median(idle)), idleGBs: gbps(median(idle)),
      busyMs: r2(median(busy)), busyGBs: gbps(median(busy)),
      syncMs: r2(median(sync)), syncGBs: gbps(median(sync)),
      loadMs: r2(median(work)),   // what the 3 queued passes take on their own, for comparison with busy
    });
  } catch (e) { res.error = String((e && e.message) || e); }
  // WebGPU: copy the same number of bytes into a mappable buffer and map it (asynchronous: the page isn't blocked)
  try {
    if (navigator.gpu) {
      const ad = await navigator.gpu.requestAdapter(), dev = ad && await ad.requestDevice();
      if (dev) {
        const n = Math.ceil(bytes / 4) * 4;
        const srcB = dev.createBuffer({ size: n, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
        const rb = dev.createBuffer({ size: n, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const total = [], copy = [];
        for (let k = 0; k < 6; k++) {
          dev.queue.writeBuffer(srcB, 0, new Uint8Array(4096).fill(k), 0, 4096);
          await dev.queue.onSubmittedWorkDone();
          const t0 = performance.now();
          const ce = dev.createCommandEncoder(); ce.copyBufferToBuffer(srcB, 0, rb, 0, n); dev.queue.submit([ce.finish()]);
          await rb.mapAsync(GPUMapMode.READ);
          const t1 = performance.now(); dst.set(new Uint8Array(rb.getMappedRange(), 0, bytes)); rb.unmap();
          const t2 = performance.now(); total.push(t2 - t0); copy.push(t2 - t1);
        }
        Object.assign(res, { webgpuMs: r2(median(total)), webgpuCopyMs: r2(median(copy)), webgpuGBs: gbps(median(total)) });
        srcB.destroy(); rb.destroy(); dev.destroy();
      } else res.webgpu = 'no device';
    } else res.webgpu = 'not in this browser';
  } catch (e) { res.webgpu = 'failed: ' + ((e && e.message) || e); }
  try { const lc = gl.getExtension('WEBGL_lose_context'); lc && lc.loseContext(); } catch (e) { /* done anyway */ }
  return res;
}
