"""The phone takes the video hardware back mid-export (Chrome reclaims codecs from a page that's been off screen:
"Codec reclaimed due to inactivity", a QuotaExceededError). The export must carry on with a new decoder / encoder
once MacroCut is back on screen, and the video must come out whole: every frame, in order, decodable, and the same
picture as an export where nothing went wrong. Also: the shake measurement survives a reclaimed decoder; a decoder
that keeps being taken away fails with a message instead of hanging; a graphics chip reset stops the export instead
of writing blank frames.
usage: reclaim.py clip.mp4 OUT [app_url]"""
import asyncio, os, sys, json, subprocess, time
import numpy as np
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OUT = sys.argv[1], sys.argv[2]
URL = sys.argv[3] if len(sys.argv) > 3 else 'http://localhost:8765/app/index.html'
ARGS = ['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu']
S = 'window.__macrocut.state'

# Wraps the real decoder/encoder. window.__plan says when to take one away:
#   decAt: after this many decoder outputs (counted over every decoder), reclaim the decoder that produced it (once,
#          or `decTimes` times: every replacement too, at once, to test giving up)
#   encAt: after this many encode() calls, wait until the encoder has finished everything (pipeline held by a fake
#          full queue, as when the page is off screen), then reclaim it
#   hideMs: pretend MacroCut goes off screen just before the reclaim and comes back after this long
#   loseGpuAt: after this many encoder outputs, lose the export's graphics context
INIT = r"""
(() => {
  const RD = window.VideoDecoder, RE = window.VideoEncoder;
  const P = () => window.__plan || {};
  const L = window.__log = { decOut: 0, encIn: 0, encOut: 0, decoders: 0, encoders: 0, reclaimedDec: 0, reclaimedEnc: 0, events: [], encWhileHidden: 0 };
  const err = () => new DOMException('Codec reclaimed due to inactivity.', 'QuotaExceededError');
  let vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => vis === 'hidden' });
  const setVis = v => { vis = v; L.events.push(v + '@' + Math.round(performance.now())); document.dispatchEvent(new Event('visibilitychange')); };
  const hideFor = ms => { if (!ms) return; setVis('hidden'); setTimeout(() => setVis('visible'), ms); };
  class FD {
    constructor(init) {
      this.o = init.output; this.e = init.error; this.dead = false; this.ls = [];
      this.d = new RD({ output: f => { if (this.dead) { f.close(); return; } L.decOut++; this.o(f); this.check(); }, error: e => { if (!this.dead) this.e(e); } });
      this.d.addEventListener('dequeue', () => { if (!this.dead) for (const l of this.ls) l(); });
      L.decoders++; this.born = L.decOut;
      if (P().decTimes && L.reclaimedDec > 0 && L.reclaimedDec < P().decTimes) setTimeout(() => this.kill(), 20);
    }
    check() { const p = P(); if (p.decAt != null && !p.decDone && L.decOut >= p.decAt) { p.decDone = true; hideFor(p.hideMs); setTimeout(() => this.kill(), 0); } }
    kill() { if (this.dead) return; this.dead = true; L.reclaimedDec++; L.events.push('reclaim decoder@' + L.decOut); try { this.d.close(); } catch (e) {} this.e(err()); }
    get state() { return this.dead ? 'closed' : this.d.state; }
    get decodeQueueSize() { return this.dead ? 0 : this.d.decodeQueueSize; }
    configure(c) { if (this.dead) throw new DOMException('closed', 'InvalidStateError'); this.d.configure(c); }
    decode(c) { if (this.dead) throw new DOMException('closed', 'InvalidStateError'); this.d.decode(c); }
    flush() { return this.dead ? Promise.reject(new DOMException('closed', 'InvalidStateError')) : this.d.flush(); }
    reset() { if (!this.dead) this.d.reset(); }
    close() { if (!this.dead) { this.dead = true; this.d.close(); } }
    addEventListener(t, l) { if (t === 'dequeue') this.ls.push(l); }
    removeEventListener() {}
    static isConfigSupported(c) { return RD.isConfigSupported(c); }
  }
  class FE {
    constructor(init) {
      this.o = init.output; this.e = init.error; this.dead = false; this.holding = false; this.ls = []; this.mine = { in: 0, out: 0 };
      this.r = new RE({ output: (c, m) => { if (this.dead) return; this.mine.out++; L.encOut++; this.o(c, m); this.check(); }, error: e => { if (!this.dead) this.e(e); } });
      this.r.addEventListener('dequeue', () => { if (!this.dead) for (const l of this.ls) l(); });
      L.encoders++;
    }
    check() {
      const p = P();
      if (this.holding && this.mine.out === this.mine.in && this.r.encodeQueueSize === 0) { this.holding = false; hideFor(p.hideMs); setTimeout(() => this.kill(), 30); }
      if (p.loseGpuAt != null && !p.gpuDone && L.encOut >= p.loseGpuAt) {
        p.gpuDone = true;
        const c = (window.__ctxs || []).find(x => x.canvas instanceof OffscreenCanvas && x.canvas.width > 300);
        if (c) { L.events.push('lose gpu@' + L.encOut); c.getExtension('WEBGL_lose_context').loseContext(); }
      }
    }
    kill() { if (this.dead) return; this.dead = true; L.reclaimedEnc++; L.events.push('reclaim encoder@' + L.encIn); try { this.r.close(); } catch (e) {} this.e(err()); }
    get state() { return this.dead ? 'closed' : this.r.state; }
    get encodeQueueSize() { return this.holding ? 99 : this.dead ? 0 : this.r.encodeQueueSize; }
    configure(c) { if (this.dead) throw new DOMException('closed', 'InvalidStateError'); this.r.configure(c); }
    encode(f, o) {
      if (this.dead) throw new DOMException('closed', 'InvalidStateError');
      if (vis === 'hidden') L.encWhileHidden++;
      this.mine.in++; L.encIn++;
      if (o && o.keyFrame) L.events.push('key@' + L.encIn);
      // fingerprint of the exact picture handed to the encoder (encoders aren't deterministic; what they're given is)
      const k = L.encIn - 1, c = f.clone(), buf = new Uint8Array(c.allocationSize());
      (L.hashes = L.hashes || []); L.pend = (L.pend || 0) + 1;
      c.copyTo(buf).then(() => { let h = 2166136261 >>> 0; for (let i = 0; i < buf.length; i += 7) h = Math.imul(h ^ buf[i], 16777619) >>> 0; L.hashes[k] = h; }).finally(() => { c.close(); L.pend--; });
      this.r.encode(f, o);
      const p = P(); if (p.encAt != null && !p.encDone && L.encIn >= p.encAt) { p.encDone = true; this.holding = true; }
    }
    flush() { return this.dead ? Promise.reject(new DOMException('closed', 'InvalidStateError')) : this.r.flush(); }
    close() { if (!this.dead) { this.dead = true; this.r.close(); } }
    addEventListener(t, l) { if (t === 'dequeue') this.ls.push(l); }
    removeEventListener() {}
    static isConfigSupported(c) { return RE.isConfigSupported(c); }
  }
  window.VideoDecoder = FD; window.VideoEncoder = FE;
  const gc = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (...a) { const c = gc.apply(this, a); if (c && /webgl/.test(a[0])) (window.__ctxs = window.__ctxs || []).push(c); return c; };
})();
"""

def frames(path):
    j = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'json', path], capture_output=True, text=True).stdout)['streams'][0]
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], capture_output=True)
    return np.frombuffer(p.stdout, np.uint8).reshape(-1, j['height'], j['width']).astype(np.float32), p.stderr.decode().strip()

def psnr(a, b): m = np.mean((a - b) ** 2); return 99.0 if m == 0 else 10 * np.log10(255 ** 2 / m)

async def run(b, name, plan, stab=False):
    ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
    await ctx.add_init_script(INIT)
    pg = await ctx.new_page(); errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
    await pg.set_input_files('#fileInput', CLIP)
    await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
    res = {'name': name}
    if stab:
        await pg.evaluate(f'window.__plan = {json.dumps(plan.get("analysis", {}))}; window.__log.decOut = 0')
        await pg.click('.dock-item[data-tab="tab-stab"]'); await pg.click('#stabLevel .pill-btn[data-level="max"]')
        await pg.wait_for_function(f'({S}.analysis && !{S}.analysing) || /couldn|fail|stopped/i.test(document.getElementById("stabStatus").textContent)', timeout=600000)
        res['analysis'] = await pg.evaluate(f'{S}.analysis ? Array.from({S}.analysis.C || []).slice(0, 400) : null')
        res['stabStatus'] = await pg.inner_text('#stabStatus')
    await pg.evaluate(f'window.__plan = {json.dumps(plan.get("export", {}))}; Object.assign(window.__log, {{ decOut: 0, encIn: 0, encOut: 0, events: [], hashes: [] }})')
    await pg.click('#btnExport'); await pg.wait_for_timeout(200)
    t0 = time.time(); await pg.click('#btnExportGo')
    await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|lost|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=300)
    res['secs'] = time.time() - t0
    await pg.wait_for_function('!window.__log.pend', timeout=30000)
    res['msg'] = await pg.inner_text('#exportMsg'); res['log'] = await pg.evaluate('window.__log'); res['errs'] = errs
    if await pg.is_visible('#btnSave'):
        async with pg.expect_download() as dl: await pg.click('#btnSave')
        path = f'{OUT}_{name}.mp4'; await (await dl.value).save_as(path); res['path'] = path
    await ctx.close()
    return res

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=ARGS)
        ref = await run(b, 'reference', {})
        refA = await run(b, 'reference_stab', {}, stab=True)
        check('reference export works', 'path' in ref, ref['msg'][:120])
        F0, e0 = frames(ref['path']); n0 = len(F0)
        print(f'   reference: {n0} frames in {ref["secs"]:.1f} s')

        r = await run(b, 'decoder', {'export': {'decAt': 40}})
        print('   events:', r['log']['events'])
        ok = 'path' in r
        check('decoder taken back mid-export: export still finishes', ok, r['msg'][:160])
        if ok:
            F, e = frames(r['path'])
            check('… every frame there, decodes cleanly', len(F) == n0 and not e, f'{len(F)} vs {n0} frames; ffmpeg: {e[:120] or "no errors"}')
            same = r['log']['hashes'] == ref['log']['hashes']
            check('… exactly the same pictures, in the same order, as the reference', same, f'{sum(a == c for a, c in zip(r["log"]["hashes"], ref["log"]["hashes"]))}/{len(ref["log"]["hashes"])} frames identical')
            check('… a new decoder was started', r['log']['decoders'] >= 2 and r['log']['reclaimedDec'] == 1, f'{r["log"]["decoders"]} decoders')
            check('… done message says it picked up where it left off', 'picked up where it left off' in r['msg'])

        r = await run(b, 'encoder_hidden', {'export': {'encAt': 50, 'hideMs': 2500}})
        print('   events:', r['log']['events'])
        ok = 'path' in r
        check('encoder taken back while off screen: export finishes once back', ok, r['msg'][:160])
        if ok:
            F, e = frames(r['path'])
            check('… every frame there, decodes cleanly', len(F) == n0 and not e, f'{len(F)} vs {n0} frames; ffmpeg: {e[:120] or "no errors"}')
            check('… exactly the same pictures, in the same order, as the reference', r['log']['hashes'] == ref['log']['hashes'], f'{sum(a == c for a, c in zip(r["log"]["hashes"], ref["log"]["hashes"]))}/{len(ref["log"]["hashes"])} frames identical')
            check('… nothing encoded while off screen', r['log']['encWhileHidden'] == 0, str(r['log']['encWhileHidden']))
            check('… new encoder starts on a key frame', any(ev == 'key@51' for ev in r['log']['events']), str([ev for ev in r['log']['events'] if ev.startswith('key')]))
            ev = r['log']['events']
            back = next((i for i, x in enumerate(ev) if x.startswith('visible')), 99)
            check('… new encoder only started once MacroCut was back on screen', 'key@51' in ev and back < ev.index('key@51'), str(ev))

        r = await run(b, 'decoder_and_encoder', {'export': {'decAt': 30, 'encAt': 80}})
        print('   events:', r['log']['events'])
        ok = 'path' in r
        check('both taken back at different times: export finishes', ok, r['msg'][:160])
        if ok:
            F, e = frames(r['path'])
            check('… every frame there, decodes cleanly', len(F) == n0 and not e, f'{len(F)} vs {n0}; ffmpeg: {e[:120] or "no errors"}')
            check('… exactly the same pictures, in the same order, as the reference', r['log']['hashes'] == ref['log']['hashes'])

        r = await run(b, 'analysis', {'analysis': {'decAt': 50}}, stab=True)
        print('   decoders reclaimed during the measurement:', r['log']['reclaimedDec'], '| stab:', r['stabStatus'][:100])
        check('… (a decoder was taken back during the measurement)', r['log']['reclaimedDec'] == 1)
        a, a0 = r.get('analysis'), refA.get('analysis')
        check('shake measurement survives a reclaimed decoder', bool(a) and len(a) == len(a0), r['stabStatus'][:100])
        if a and a0 and len(a) == len(a0):
            d = float(np.max(np.abs(np.array(a, float) - np.array(a0, float))))
            check('… same measurement as without', d < 1e-6, f'max difference {d:.2e}')

        r = await run(b, 'decoder_keeps_dying', {'export': {'decAt': 20, 'decTimes': 9}})
        print('   events:', r['log']['events'][:8])
        check('a decoder that keeps being taken away: export stops with a message (no hang)', 'path' not in r and ('stopped' in r['msg'].lower() or 'failed' in r['msg'].lower()), r['msg'][:160])
        check('… gave up after a few tries', 3 <= r['log']['decoders'] <= 6, f'{r["log"]["decoders"]} decoders')

        r = await run(b, 'gpu_lost', {'export': {'loseGpuAt': 30}})
        print('   events:', r['log']['events'], '|', r['msg'][:140])
        bad = False
        if 'path' in r:
            F, e = frames(r['path'])
            # any frame that is flat (blank or green) would be the bug
            bad = any(np.std(f) < 2 for f in F)
            check('graphics reset: no blank frames written', not bad, f'{len(F)} frames')
        else:
            check('graphics reset: export stops with a message', 'graphics chip' in r['msg'], r['msg'][:160])
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')

asyncio.run(main())
