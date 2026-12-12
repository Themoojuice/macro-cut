"""Nothing redraws the page for no reason: no animation loop while the preview is paused, and during an export the
progress text and bar change at most about once a second (Chrome's encoder slows down while a page keeps
redrawing). The preview still draws while playing, and −1 / +1 step one frame per tap and keep stepping while held.
usage: quiet.py clip.mp4 [app_url]"""
import asyncio, os, sys, time
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'
COUNT = """
(() => {
  const raf = window.requestAnimationFrame.bind(window);
  window.__raf = 0;
  window.requestAnimationFrame = cb => { window.__raf++; return raf(cb); };
})();
"""
async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        await ctx.add_init_script(COUNT)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.wait_for_timeout(1500)
        # paused: no animation loop
        r0 = await pg.evaluate('window.__raf'); await pg.wait_for_timeout(2000); r1 = await pg.evaluate('window.__raf')
        check('paused: no animation loop running', r1 - r0 <= 4, f'{r1 - r0} animation frames asked for in 2 s')
        # playing: the preview keeps drawing
        t0 = await pg.evaluate('document.getElementById("curTime").textContent')
        await pg.click('#btnPlay'); await pg.wait_for_timeout(1500)
        r2 = await pg.evaluate('window.__raf'); t1 = await pg.evaluate('document.getElementById("curTime").textContent')
        await pg.click('#btnPlay'); await pg.wait_for_timeout(600)
        check('playing: preview advances and draws', t1 != t0 and r2 - r1 > 20, f'{t0} → {t1}, {r2 - r1} animation frames')
        r3 = await pg.evaluate('window.__raf'); await pg.wait_for_timeout(2000); r4 = await pg.evaluate('window.__raf')
        check('paused again: loop stops', r4 - r3 <= 4, f'{r4 - r3} in 2 s')
        # −1 / +1
        idx = lambda: pg.evaluate(f'(() => {{ const T = {S}.clip.times, t = document.getElementById("video").currentTime; let k = 0; for (let i = 0; i < T.length; i++) if (T[i] <= t + 1e-4) k = i; return k; }})()')
        await pg.wait_for_timeout(300)
        await pg.click('#btnNext'); await pg.wait_for_timeout(400)   # first tap lands on a whole frame
        k0 = await idx()
        await pg.click('#btnNext'); await pg.wait_for_timeout(400); k1 = await idx()
        await pg.click('#btnNext'); await pg.wait_for_timeout(400); k2 = await idx()
        await pg.click('#btnPrev'); await pg.wait_for_timeout(400); k3 = await idx()
        check('+1 / −1 tap: one frame each', (k1 - k0, k2 - k1, k3 - k2) == (1, 1, -1), f'{k0} → {k1} → {k2} → {k3}')
        box = await pg.locator('#btnNext').bounding_box()
        await pg.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        await pg.mouse.down(); await pg.wait_for_timeout(1500); await pg.mouse.up(); await pg.wait_for_timeout(500)
        k4 = await idx()
        check('+1 held: keeps stepping', k4 - k3 >= 5, f'{k3} → {k4} in 1.5 s')
        await pg.wait_for_timeout(500); k5 = await idx()
        check('… and stops when let go', k5 == k4, f'{k4} → {k5}')
        # export: count changes to the progress text and bar
        await pg.evaluate("""(() => {
          window.__mut = []; const t0 = performance.now();
          const o = new MutationObserver(ms => { for (const m of ms) window.__mut.push(Math.round(performance.now() - t0)); });
          o.observe(document.getElementById('exportMsg'), { childList: true, characterData: true, subtree: true });
          o.observe(document.getElementById('exportBar'), { attributes: true, attributeFilter: ['style'] });
        })()""")
        await pg.click('#btnExport'); await pg.wait_for_timeout(200)
        t0 = time.time(); await pg.click('#btnExportGo')
        await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=600000, polling=500)
        secs = time.time() - t0
        mut = await pg.evaluate('window.__mut'); msg = await pg.inner_text('#exportMsg')
        check('export finished', 'Saved' in msg, msg[:100])
        per_s = len(mut) / max(1, secs)
        check('export: progress changes the page about once a second at most', per_s < 3, f'{len(mut)} changes in {secs:.0f} s ({per_s:.1f}/s)')
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
