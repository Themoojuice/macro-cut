"""Light the spider, end to end in the browser: finds it, lights it, one tap puts it right, undo, saving and reopening,
preview = export = still, Stop, and what happens when the finder can't run.
Usage: spider.py clip.mp4 outdir [tap-x tap-y]      (serve the repo at http://localhost:8765/app first)
clip.mp4: a short clip (5–10 s) with a spider in it from the start; tap: where it is in the first frame (0…1)"""
import asyncio, base64, json, os, subprocess, sys, time
import numpy as np, cv2
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OUT = sys.argv[1:3]; TX, TY = (float(v) for v in (sys.argv[3:5] or ('.5', '.5'))); os.makedirs(OUT, exist_ok=True)
S = 'window.__macrocut.state'; fails = []
def check(n, ok, x=''):
    print(('PASS ' if ok else 'FAIL ') + n + (f'  {x}' if x != '' else ''), flush=True)
    if not ok: fails.append(n)
FREE = "document.getElementById('lightBusy').style.display === 'none'"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        async def page(route=None):
            c = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, accept_downloads=True, service_workers='block'); pg = await c.new_page(); errs = []
            if route: await pg.route(route[0], route[1])
            pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' and 'favicon' not in m.text else None)
            await pg.goto(f'http://localhost:8765/{os.environ.get("APP", "app")}/index.html'); await pg.wait_for_timeout(500); return pg, errs
        async def open_clip(pg, f=CLIP): await pg.set_input_files('#fileInput', f); await pg.wait_for_function(f'{S}.clip && {S}.previewInfo', timeout=60000); await pg.wait_for_timeout(1000)
        async def free(pg, t=900): await pg.wait_for_timeout(300); await pg.wait_for_function(FREE, timeout=t * 1000); await pg.wait_for_timeout(300)
        async def look(pg): await pg.click('.dock-item[data-tab="tab-look"]'); await pg.wait_for_timeout(250)
        async def st(pg): return await pg.evaluate(f'''() => {{ const s = {S}, F = s.tracks.get(s.spot.tr); return {{ spot: s.spot, even: s.even.on, adj: s.look.adj, looks: F ? F.i : null, seen: F ? F.v.filter(v => v === v).length : 0, taps: F ? F.taps.length : 0, info: document.getElementById('spotInfo').innerText, toast: document.getElementById('toast').textContent }}; }}''')
        async def picture(pg):   # what's on screen, at the preview's own size, nothing over it
            u = await pg.evaluate(f"(async () => {{ const B = await import('./js/app/base.js'); {S}.showSpot = 0; B.draw(); return B.view.toDataURL('image/png'); }})()"); return cv2.imdecode(np.frombuffer(base64.b64decode(u.split(',')[1]), np.uint8), 1)
        async def into(pg, id): await pg.evaluate(f"document.getElementById('{id}').scrollIntoView({{ block: 'center' }})"); await pg.wait_for_timeout(120)
        async def seek(pg, t): await pg.evaluate(f'window.__macrocut.seek({t})'); await pg.wait_for_timeout(900)
        pg, errs = await page(); await open_clip(pg); await look(pg); plain = await picture(pg); s0 = await st(pg)
        # Stop while it's measuring, then while it's looking: nothing changes
        await pg.click('#btnSpider'); await pg.wait_for_timeout(1500); await pg.click('#btnLightStop'); await free(pg, 60); s = await st(pg)
        check('Stop while measuring: nothing changed', s['spot'] == s0['spot'] and s['adj'] == {} and not s['even'], s['toast'])
        t = time.time(); await pg.click('#btnSpider'); await pg.wait_for_function("document.getElementById('lightStrip').children.length > 1", timeout=900000); await pg.screenshot(path=f'{OUT}/1_looking.png'); await pg.click('#btnLightStop'); await free(pg, 60); s = await st(pg)
        check('Stop while looking: nothing changed, preview back', s['spot'] == s0['spot'] and s['adj'] == {} and np.abs((await picture(pg)).astype(int) - plain).mean() < 1, s['toast'])
        # all the way
        t = time.time(); await pg.click('#btnSpider'); await free(pg); s = await st(pg); await pg.screenshot(path=f'{OUT}/2_lit.png')
        check('finds the spider and lights it', s['spot']['on'] and s['seen'] >= 0.5 * len(s['looks']), f"{s['seen']} of {len(s['looks'])} looks, {time.time() - t:.0f} s: {s['toast']}"); check('says so in the box', 'Found in' in s['info'], s['info']); first = s
        await pg.wait_for_timeout(2600); lit = await picture(pg); check('the picture changed', np.abs(lit.astype(int) - plain).mean() > 0.5)
        await pg.click('#btnSpider'); t = time.time(); await free(pg); s = await st(pg); same = all(abs((s['adj'].get(k, 0)) - first['adj'].get(k, 0)) < 0.021 for k in set(s['adj']) | set(first['adj'])) and abs(s['spot']['lift'] - first['spot']['lift']) < 0.06
        check('pressed again: the same light, straight away (no stacking up)', same and time.time() - t < 40, f'{time.time() - t:.0f} s'); await pg.wait_for_timeout(2400)
        # undo and redo
        while await pg.evaluate("!document.getElementById('btnUndo').disabled"): await pg.click('#btnUndo'); await pg.wait_for_timeout(500)
        s = await st(pg); check('undone in full: as opened', not s['spot']['on'] and s['adj'] == {} and not s['even'] and np.abs((await picture(pg)).astype(int) - plain).mean() < 1, s['toast'])
        while await pg.evaluate("!document.getElementById('btnRedo').disabled"): await pg.click('#btnRedo'); await pg.wait_for_timeout(500)
        check('redone: lit again', np.abs((await picture(pg)).astype(int) - lit).mean() < 1.5)
        # a tap
        await seek(pg, 0); await into(pg, 'btnSpotTap'); await pg.click('#btnSpotTap'); await pg.wait_for_timeout(300); await pg.screenshot(path=f'{OUT}/3_picking.png'); await pg.click('#btnSpotTap'); await pg.wait_for_timeout(200); check('Cancel leaves tapping', await pg.evaluate(f'{S}.showSpot') == 0)
        await pg.click('#btnSpotTap'); await pg.wait_for_timeout(200); bx = await pg.locator('#view').bounding_box(); t = time.time(); await pg.mouse.click(bx['x'] + TX * bx['width'], bx['y'] + TY * bx['height']); await free(pg); s = await st(pg); await pg.screenshot(path=f'{OUT}/4_tapped.png')
        check('one tap: followed through the clip', s['taps'] == 1 and s['spot']['on'] and s['seen'] >= 3, f"{s['seen']} of {len(s['looks'])}, {time.time() - t:.0f} s"); n = len(s['looks']); await pg.wait_for_timeout(2400)
        D = await pg.evaluate(f'{S}.clip.duration'); T = await pg.evaluate(f'{S}.clip.times'); i = next(k for k in range(len(T) // 4, len(T)) if k not in s['looks']); await seek(pg, T[i] + .002); await into(pg, 'btnSpotTap'); await pg.click('#btnSpotTap'); await pg.wait_for_timeout(200)
        xy = await pg.evaluate(f'''() => {{ const s = {S}, F = s.tracks.get(s.spot.tr); let k = 0; F.i.forEach((x, j) => {{ if (Math.abs(x - {i}) < Math.abs(F.i[k] - {i})) k = j; }}); let a = 0, x = 0, y = 0; F.raw[k].forEach((v, q) => {{ a += v; x += v * (q % F.w); y += v * (q / F.w | 0); }}); return [(x / a + .5) / F.w, (y / a + .5) / F.h]; }}'''); await pg.mouse.click(bx['x'] + xy[0] * bx['width'], bx['y'] + xy[1] * bx['height']); await free(pg); s = await st(pg)
        check('a tap on a frame it hadn\'t looked at: looks there too', len(s['looks']) == n + 1 and i in s['looks'] and s['taps'] == 2, f"{len(s['looks'])} looks, {s['taps']} taps"); await pg.wait_for_timeout(2400)
        # sliders, on/off, ❖
        await into(pg, 'spotLift'); a = await picture(pg); await pg.evaluate("(() => { const e = document.getElementById('spotLift'); e.value = 100; e.dispatchEvent(new Event('input')); })()"); await pg.wait_for_timeout(300); c = await picture(pg); up = c.astype(int).mean(2) - a.astype(int).mean(2); check('Spider slider: brighter, and only there', (up > 4).sum() > 300 and (up > 4).mean() < 0.4 and up.mean() > 0, f'{100 * (up > 4).mean():.1f}% of the picture, by {up[up > 4].mean() if (up > 4).any() else 0:.0f} of 255')
        await pg.click('#spotOn'); await pg.wait_for_timeout(300); check('switched off: its own light is gone, the sliders stay', await pg.evaluate(f'!{S}.spot.on && Object.keys({S}.look.adj).length > 0')); await pg.click('#spotOn'); await pg.wait_for_timeout(300); check('and back', np.abs((await picture(pg)).astype(int) - c).mean() < 0.5)
        await pg.click('#btnUndo'); await pg.wait_for_timeout(500); await pg.click('#btnUndo'); await pg.wait_for_timeout(500); await pg.click('#btnUndo'); await pg.wait_for_timeout(700)
        # preview = still = export
        await pg.evaluate(f'{S}.spot = {{ ...{S}.spot, on: true }}'); t1 = T[int(len(T) * .4)]; await seek(pg, t1 + .002); pv = await picture(pg); t1 = await pg.evaluate(f'{S}.mediaTime')
        await into(pg, 'btnSpotShow'); await pg.click('#btnSpotShow'); await pg.wait_for_timeout(300)   # What's lit stays on from here: it's for looking, and must not get into anything saved
        await pg.click('#btnStill'); await pg.wait_for_timeout(400)
        async with pg.expect_download(timeout=60000) as dl: await pg.click('#btnThisFrame')
        await (await dl.value).save_as(f'{OUT}/still.png'); still = cv2.imread(f'{OUT}/still.png'); await pg.click('#btnShotsClose'); fit = lambda im: cv2.resize(im, (pv.shape[1], pv.shape[0]), interpolation=cv2.INTER_AREA).astype(int)
        check('a still looks like the preview, What\'s lit or not', np.abs(fit(still) - pv).mean() < 3, f'{np.abs(fit(still) - pv).mean():.2f} of 255 apart')
        await pg.click('#btnExport'); await pg.wait_for_timeout(500)
        async with pg.expect_download(timeout=3600000) as dl: await pg.click('#btnExportGo')
        await (await dl.value).save_as(f'{OUT}/lit.mp4'); await pg.wait_for_timeout(500); await pg.evaluate("document.getElementById('exportSheet').classList.remove('open')")
        cap = cv2.VideoCapture(f'{OUT}/lit.mp4'); k = round(t1 * cap.get(cv2.CAP_PROP_FPS)); best = 1e9
        for j in range(k + 2):
            ok, f = cap.read()
            if ok and j >= k - 1: best = min(best, np.abs(fit(f) - pv).mean())
        check('the export looks like the preview, What\'s lit or not', best < 3.5, f'{best:.2f} of 255 apart (as filmed: {np.abs(fit(plain) - pv).mean():.1f} at another moment)')
        # brightness doesn't pump: the finished video against the clip, frame to frame
        def g(f):
            c, o = cv2.VideoCapture(f), []
            while True:
                ok, x = c.read()
                if not ok: return np.array(o)
                o.append(cv2.cvtColor(cv2.resize(x, None, fx=.25, fy=.25, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).mean())
        a, c = g(CLIP), g(f'{OUT}/lit.mp4'); m = min(len(a), len(c)); da, dc = np.abs(np.diff(np.log(a[:m] + 4))), np.abs(np.diff(np.log(c[:m] + 4))); check('no new flicker from frame to frame', np.percentile(dc, 98) < np.percentile(da, 98) * 1.6 + 0.006, f'98th percentile {np.percentile(da, 98):.4f} → {np.percentile(dc, 98):.4f}')
        # saved, reopened; trimmed differently; started over
        await pg.wait_for_timeout(1500); s = await st(pg); await pg.reload(); await pg.wait_for_timeout(700); await open_clip(pg); await look(pg); r = await st(pg); check('reopened: all of it back', r['spot'] == s['spot'] and r['looks'] == s['looks'] and r['taps'] == s['taps'], r['info'])
        await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.click('#btnStartOver'); await pg.wait_for_timeout(700); s = await st(pg); check('Start over: gone', not s['spot']['on'] and s['looks'] is None)
        # only part of it kept, then more of it
        await pg.evaluate(f"(async () => {{ const B = await import('./js/app/base.js'); {S}.segments = [{{ start: {D * .3}, end: {D * .45} }}]; B.invalidate(); B.persist(); }})()"); await look(pg); await seek(pg, D * .35); await pg.click('#btnSpider'); await free(pg); s = await st(pg)
        check('looks only at the parts you keep', all(D * .3 - .1 <= T[i] <= D * .45 + .1 for i in s['looks']), f"{len(s['looks'])} looks"); await pg.wait_for_timeout(2300)
        await pg.evaluate(f"(async () => {{ const B = await import('./js/app/base.js'); {S}.segments = [{{ start: 0, end: {D} }}]; B.invalidate(); (await import('./js/app/controls.js')).syncControls(); }})()"); await pg.wait_for_timeout(300); s = await st(pg); check('more of the clip kept since: it says so' if D * .55 > 2.6 else 'more kept (too short to matter)', D * .55 <= 2.6 or 'kept more' in s['info'], s['info'][:60])
        check('no errors', not errs, errs[:4]); await pg.context.close()
        # the finder can't run: the ordinary Auto light steps in
        for what, route in (('the network can\'t be loaded', ('**/subject.bin', lambda r: r.abort())), ('the engine won\'t start', ('**/subject.wasm', lambda r: r.fulfill(status=200, content_type='application/wasm', body=b'not wasm')))):
            pg, errs = await page(route); await open_clip(pg); await look(pg); await pg.click('#btnSpider'); await free(pg); await pg.wait_for_function(f"document.getElementById('toast').textContent.includes('couldn')", timeout=60000); s = await st(pg); check(f'{what}: ordinary Auto light instead, and says so', len(s['adj']) > 0 and not s['spot']['on'], s['toast']); await pg.context.close()
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}'); sys.exit(1 if fails else 0)
asyncio.run(main())
