"""UV clip, end to end: flicker stripes found and removed (preview + export), steadied on a black background without
zooming in, UV glow look, 0.8× every frame once at 24 fps. Saves the export for measuring (test/uv_measure.py).
Usage: uv_e2e.py clip.mp4 out.mp4 [shots dir]
clip.mp4: a UV-fluorescence clip with rolling flicker stripes (H.264, e.g. a cut of 20261220_015329)."""
import asyncio, os, sys, json
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OUT = sys.argv[1], sys.argv[2]
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None
S = 'window.__macrocut.state'

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f'  {extra}' if extra else ''))
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.on('console', lambda m: print('  console:', m.text) if m.type in ('error', 'warning') and 'stripes' in m.text else None)
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(800)
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.wait_for_timeout(300)
        check('Look tab offers a stripes check', await pg.is_visible('#btnStripesCheck'))
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/1_look_before.png')
        await pg.click('#btnStripesCheck')
        await pg.wait_for_function(f'{S}.analysis && !{S}.analysing', timeout=900000)
        await pg.wait_for_timeout(1500)
        band = await pg.evaluate(f'(() => {{ const b = {S}.analysis.band; return b && {{ found: b.found, F: b.F, nu: b.nu, depth: b.depth, peak: b.peak, gains: b.gains, why: b.why }}; }})()')
        print('   band:', json.dumps(band))
        check('stripes found', bool(band and band['found']))
        if band and band.get('F'):
            check('spacing ≈ 3.2–3.4 per picture height', 3.1 < band['F'] < 3.45, f"{band['F']:.3f}")
            check('drifting ≈ 4.5 a second', 4.4 < abs(band['nu']) < 4.65, f"{band['nu']:.3f}")
            check('depth ≈ 2.5–4.5%', 0.02 < band['depth'] < 0.045, f"{band['depth']:.4f}")
        info = await pg.inner_text('#stripesInfo'); print('   info:', info)
        check('says it is removing them, drifting up', 'Removing' in info and 'drifting up' in info)
        check('toggle on by itself', await pg.is_checked('#stripesOn'))
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/2_look_found.png')
        # preview: the frame shown with and without (strength 0) differs in horizontal bands
        async def rows():
            return await pg.evaluate('''() => { const v = document.getElementById('view'), W = v.width, H = v.height;
              const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const g = cv.getContext('2d'); g.drawImage(v, 0, 0);
              const px = g.getImageData(0, 0, W, H).data, out = [];
              for (let y = 0; y < H; y++) { let s = 0, n = 0; for (let x = 0; x < W; x++) { const i = 4 * (y * W + x), l = px[i] + px[i + 1] + px[i + 2]; if (l > 120) { s += l; n++; } } out.push(n > 20 ? s / n : null); }
              return out; }''')
        on = await rows()
        await pg.uncheck('#stripesOn'); await pg.wait_for_timeout(600)
        off = await rows()
        diff = [a / b - 1 for a, b in zip(on, off) if a and b]
        import statistics
        sd = statistics.pstdev(diff) if diff else 0
        check('preview changes row by row when stripes are removed', sd > 0.004, f'row-gain spread {sd:.4f}')
        await pg.check('#stripesOn'); await pg.wait_for_timeout(300)
        # UV glow look
        await pg.click('#lookPresets .pill-btn[data-preset="uv"]'); await pg.wait_for_timeout(300)
        check('UV glow preset picked', await pg.evaluate(f'{S}.look.preset') == 'uv')
        # stabilise: black background found → steady without zooming in
        await pg.click('.dock-item[data-tab="tab-stab"]'); await pg.wait_for_timeout(300)
        check('black background offered and on', await pg.is_visible('#darkRow') and await pg.is_checked('#stabDark'))
        await pg.evaluate('window.__macrocut.setStabOn(true)'); await pg.wait_for_timeout(1200)
        crop = await pg.evaluate(f'{S}.plan.cropPct')
        check('no zoom-in', abs(crop) < 1e-6, f'crop {crop:.2f}%')
        status = await pg.inner_text('#stabStatus'); print('   stab:', status)
        check('says black background', 'black background' in status)
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/3_stab_black.png')
        # turning it off goes back to zooming in
        await pg.uncheck('#stabDark'); await pg.wait_for_timeout(800)
        crop2 = await pg.evaluate(f'{S}.plan.cropPct')
        check('off: normal steadying zooms in again', crop2 > 1, f'crop {crop2:.1f}%')
        await pg.check('#stabDark'); await pg.wait_for_timeout(800)
        # speed: every frame once
        await pg.click('.dock-item[data-tab="tab-speed"]'); await pg.wait_for_timeout(300)
        chips = await pg.inner_text('#conformGroup'); print('   chips:', chips)
        check('offers 0.8× every frame once at 24 fps', '0.8×' in chips and '24 fps' in chips)
        await pg.click('#conformGroup .pill-btn'); await pg.wait_for_timeout(300)
        sp = await pg.evaluate(f'{S}.speed'); sinfo = await pg.inner_text('#speedInfo')
        check('speed 0.8, says every frame once', abs(sp - 0.8) < 1e-9 and 'Every frame once' in sinfo, sinfo[:80])
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/4_speed.png')
        await pg.wait_for_timeout(1200)   # let the speed change settle into its own undo step
        # undo brings the stripes setting back too
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.uncheck('#stripesOn'); await pg.wait_for_timeout(900)
        await pg.click('#btnUndo'); await pg.wait_for_timeout(900)
        check('undo restores stripe removal', await pg.evaluate(f'{S}.deband.on !== false'))
        # export
        await pg.click('#btnExport'); await pg.wait_for_timeout(500)
        summ = await pg.inner_text('#exportSummary'); print('   summary:', summ)
        check('summary: 24 fps every frame once, stripes removed, black background', '24 fps (every frame once)' in summ and 'flicker stripes removed' in summ and 'black background' in summ)
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/5_export.png')
        async with pg.expect_download(timeout=1800000) as dl:
            await pg.click('#btnExportGo')
        d = await dl.value; await d.save_as(OUT)
        await pg.wait_for_timeout(500)
        msg = await pg.inner_text('#exportMsg'); print('   ', msg[:160])
        check('exported', os.path.getsize(OUT) > 100000)
        # reload: the measurement (with stripes and glow) and the settings come back
        await pg.reload(); await pg.wait_for_timeout(800)
        await pg.set_input_files('#fileInput', CLIP); await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(1500)
        back = await pg.evaluate(f'({{ found: !!({S}.analysis && {S}.analysis.band && {S}.analysis.band.found), dark: !!({S}.analysis && {S}.analysis.glow), speed: {S}.speed, preset: {S}.look.preset }})')
        check('reopened: stripes, glow and settings restored', back['found'] and back['dark'] and abs(back['speed'] - 0.8) < 1e-9 and back['preset'] == 'uv', json.dumps(back))
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
