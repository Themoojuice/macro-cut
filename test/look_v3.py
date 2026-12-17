"""Look v3: white balance (💧 tap a grey card → it comes out grey; "filmed at 4000 K, should be 5000 K" fix), folding
sections with change dots, colour mixer (one colour changes, greys don't), colour wheels, whites/blacks, vignette,
histogram over the picture, old saved warmth/tint migrate, preview = still render.
Usage: look_v3.py scene.mp4 [screenshot dir]
scene.mp4: test/make_scene.py output (grey card at x 60–200, y 80–200 of 1280×720, filmed with a known cast)."""
import asyncio, json, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]; SHOTS = sys.argv[2] if len(sys.argv) > 2 else None
S = 'window.__macrocut.state'
CAST = (1 / 3, 0.15)   # what make_scene.py's default cast needs: 4000 K → 5000 K, and a little pinker

async def main():
    fails = []
    def check(name, ok):
        print(('PASS ' if ok else 'FAIL ') + name)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, device_scale_factor=2, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")')
        # a look saved before Look v3, with the old "Cool ↔ warm" and "Green ↔ pink"
        await pg.evaluate('''localStorage.setItem("macrocut.looks", JSON.stringify([{name: "Old warm", look: {preset: "natural", off: false, adj: {warmth: 1, tint: -0.4}}}]))''')
        await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(1200)
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.wait_for_timeout(500)
        settle = lambda: pg.wait_for_timeout(500)
        look = lambda: pg.evaluate(f'JSON.parse(JSON.stringify({S}.look))')
        # card colour as shown: average a patch of the preview canvas (the picture as you see it)
        async def patch(fx0, fy0, fx1, fy1):
            return await pg.evaluate('''([a, b, c, d]) => { const v = document.getElementById('view'), W = v.width, H = v.height;
              const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const g = cv.getContext('2d'); g.drawImage(v, 0, 0);
              const x0 = Math.round(a * W), y0 = Math.round(b * H), w = Math.round((c - a) * W), h = Math.round((d - b) * H), px = g.getImageData(x0, y0, w, h).data;
              const s = [0, 0, 0]; for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) s[k] += px[i + k]; return s.map(x => x / (px.length / 4)); }''', [fx0, fy0, fx1, fy1])
        card = lambda: patch(75 / 1280, 95 / 720, 185 / 1280, 185 / 720)
        spread = lambda c: max(c) - min(c)
        # sections
        heads = await pg.evaluate('[...document.querySelectorAll(".look-sec-head .t")].map(x => x.textContent)')
        check(f'sections in order ({heads})', heads == ['White balance', 'Light', 'Detail', 'Colour', 'Colour mixer', 'Colour wheels', 'Vignette'])
        opened = await pg.evaluate('[...document.querySelectorAll(".look-sec.open")].map(x => x.dataset.sec)')
        check(f'white balance, light, detail, colour open; mixer, wheels, vignette folded ({opened})', opened == ['wb', 'light', 'detail', 'colour'])
        labels = await pg.evaluate('[...document.querySelectorAll("#lookSliders .look-row .control-label span")].slice(0, 14).map(x => x.firstChild.textContent.trim())')
        check(f'editor names: Temperature, Tint, Saturation, Vibrance, Whites, Blacks ({labels})', all(x in labels for x in ['Temperature', 'Tint', 'Saturation', 'Vibrance', 'Whites', 'Blacks']))
        c0 = await card()
        check(f'grey card is visibly off before the fix ({[round(x) for x in c0]})', spread(c0) > 15)
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/look_v3_1_before.png')
        # 💧 pick white on the grey card
        await pg.click('#btnPickWhite'); await settle()
        check('pick mode shows on the picture', await pg.evaluate('document.getElementById("view").classList.contains("picking")'))
        r = await pg.evaluate('(() => { const r = document.getElementById("view").getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()')
        await pg.mouse.click(r[0] + r[2] * 130 / 1280, r[1] + r[3] * 140 / 720); await pg.wait_for_timeout(900)
        L = await look()
        t, n = L['adj'].get('temp', 0), L['adj'].get('wbTint', 0)
        check(f'picked white → temp {t:.3f} ≈ {CAST[0]:.3f}, tint {n:.3f} ≈ {CAST[1]:.3f}', abs(t - CAST[0]) < 0.04 and abs(n - CAST[1]) < 0.05)
        c1 = await card()
        check(f'grey card comes out grey ({[round(x) for x in c1]}, spread {spread(c1):.1f})', spread(c1) < 4)
        check('pick mode ends after the tap', not await pg.evaluate('document.getElementById("view").classList.contains("picking")'))
        mean = await pg.text_content('#wbMeaning')
        check(f'temperature explained in kelvin ({mean})', '4000 K' in mean and '5000 K' in mean)
        wbdot = await pg.evaluate('document.querySelector(\'.look-sec[data-sec="wb"]\').classList.contains("changed")')
        check('White balance heading shows a change dot', wbdot)
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/look_v3_2_picked.png')
        # undo goes back
        await pg.click('#btnUndo'); await pg.wait_for_timeout(900)
        L = await look()
        check('undo removes the picked white balance', 'temp' not in L['adj'] and 'wbTint' not in L['adj'])
        # Fix row: filmed at 4000 K, should be 5000 K
        await pg.select_option('#wbFilmed', '4000'); await pg.select_option('#wbWanted', '5000'); await pg.click('#btnWbFix'); await settle()
        L = await look(); t = L['adj'].get('temp', 0)
        check(f'Fix 4000 K → 5000 K sets temperature +33 ({t:.4f})', abs(t - 1 / 3) < 1e-6)
        lab = await pg.evaluate('document.querySelector(\'.look-row[data-key="temp"] b\').textContent')
        check(f'temperature reads +33 ({lab})', lab == '+33')
        c2 = await card()
        check(f'card is near grey with temperature alone (blue gone: b−r {c2[2] - c2[0]:.1f}, was {c0[2] - c0[0]:.1f}; the clip also has a tint)', abs(c2[2] - c2[0]) < 7 and abs(c0[2] - c0[0]) > 20)
        # old saved look: warmth 1 / tint −0.4 → temp 29/150, wbTint −0.2
        await pg.evaluate('''[...document.querySelectorAll("#myLooks .pill-btn")].find(b => b.textContent.includes("Old warm")).click()''')
        await settle(); L = await look()
        check(f'old saved warmth/tint migrate ({L["adj"]})', abs(L['adj'].get('temp', 0) - 29 / 150) < 1e-6 and abs(L['adj'].get('wbTint', 0) + 0.2) < 1e-6 and 'warmth' not in L['adj'])
        await pg.click('#btnLookReset'); await settle()
        # folding: tap a heading
        await pg.click('.look-sec[data-sec="mixer"] .look-sec-head'); await settle()
        check('tapping Colour mixer opens it', await pg.evaluate('document.querySelector(\'.look-sec[data-sec="mixer"]\').classList.contains("open")'))
        vis = await pg.evaluate('[...document.querySelectorAll(\'.look-sec[data-sec="mixer"] .look-row\')].filter(r => r.style.display !== "none").map(r => r.dataset.key)')
        check(f'only the picked colour\'s 3 sliders show ({vis})', vis == ['redHue', 'redSat', 'redLum'])
        # greens: pull saturation right down → the leaf goes grey-green, the grey card doesn't move, the orange patch doesn't
        await pg.click('#lookMixerBands .band[data-band="green"]'); await settle()
        leaf0, card0, orange0 = await patch(700 / 1280, 520 / 720, 900 / 1280, 560 / 720), await card(), await patch(585 / 1280, 362 / 720, 615 / 1280, 378 / 720)
        sl = pg.locator('.look-row[data-key="greenSat"] input')
        await sl.evaluate('(el) => { el.value = -100; el.dispatchEvent(new Event("input", { bubbles: true })); }'); await settle()
        leaf1, card1, orange1 = await patch(700 / 1280, 520 / 720, 900 / 1280, 560 / 720), await card(), await patch(585 / 1280, 362 / 720, 615 / 1280, 378 / 720)
        check(f'greens − : leaf loses its colour ({spread(leaf0):.0f} → {spread(leaf1):.0f})', spread(leaf1) < 0.35 * spread(leaf0))
        check(f'greens − : grey card unchanged ({max(abs(a - b) for a, b in zip(card0, card1)):.1f})', max(abs(a - b) for a, b in zip(card0, card1)) < 2)
        check(f'greens − : orange patch unchanged ({max(abs(a - b) for a, b in zip(orange0, orange1)):.1f})', max(abs(a - b) for a, b in zip(orange0, orange1)) < 4)
        check('green swatch marked changed', await pg.evaluate('document.querySelector(\'#lookMixerBands .band[data-band="green"]\').classList.contains("changed")'))
        if SHOTS: await pg.locator('.look-sec[data-sec="mixer"]').scroll_into_view_if_needed(); await pg.screenshot(path=f'{SHOTS}/look_v3_3_mixer.png') if SHOTS else None
        # colour wheels: drag the shadows dot towards blue → shadows go blue, the white card stays white
        await pg.click('.look-sec[data-sec="wheels"] .look-sec-head'); await settle()
        wb = await pg.locator('.wheel canvas').first.bounding_box()
        white0 = await patch(230 / 1280, 95 / 720, 290 / 1280, 185 / 720)
        body0 = await patch(660 / 1280, 420 / 720, 760 / 1280, 450 / 720)
        cx, cy = wb['x'] + wb['width'] / 2, wb['y'] + wb['height'] / 2
        await pg.mouse.move(cx, cy); await pg.mouse.down(); await pg.mouse.move(cx - 10, cy + 40, steps=6); await pg.mouse.up(); await settle()
        L = await look()
        check(f'shadows wheel dragged ({L["adj"].get("shadeX", 0):.2f}, {L["adj"].get("shadeY", 0):.2f})', L['adj'].get('shadeY', 0) < -0.3)
        body1, white1 = await patch(660 / 1280, 420 / 720, 760 / 1280, 450 / 720), await patch(230 / 1280, 95 / 720, 290 / 1280, 185 / 720)
        check(f'dark spider body turns bluer ({[round(x) for x in body0]} → {[round(x) for x in body1]})', (body1[2] - body1[0]) > (body0[2] - body0[0]) + 2)
        check(f'white card barely moves ({max(abs(a - b) for a, b in zip(white0, white1)):.1f})', max(abs(a - b) for a, b in zip(white0, white1)) < 3)
        if SHOTS: await pg.locator('.look-sec[data-sec="wheels"]').scroll_into_view_if_needed(); await pg.screenshot(path=f'{SHOTS}/look_v3_4_wheels.png') if SHOTS else None
        # double-tap clears (the screenshot may have scrolled the drawer: find the wheel again)
        wb = await pg.locator('.wheel canvas').first.bounding_box(); cx, cy = wb['x'] + wb['width'] / 2, wb['y'] + wb['height'] / 2
        await pg.mouse.click(cx, cy); await pg.mouse.click(cx, cy); await settle()
        L = await look()
        check('double-tap clears the wheel', 'shadeX' not in L['adj'] and 'shadeY' not in L['adj'])
        # vignette darkens corners, not the middle
        await pg.click('.look-sec[data-sec="finish"] .look-sec-head'); await settle()
        corner0, mid0 = await patch(0.0, 0.88, 0.06, 0.99), await patch(0.47, 0.47, 0.53, 0.53)
        await pg.locator('.look-row[data-key="vignette"] input').evaluate('(el) => { el.value = -100; el.dispatchEvent(new Event("input", { bubbles: true })); }'); await settle()
        corner1, mid1 = await patch(0.0, 0.88, 0.06, 0.99), await patch(0.47, 0.47, 0.53, 0.53)
        check(f'vignette darkens the corner ({sum(corner0):.0f} → {sum(corner1):.0f}), not the middle ({sum(mid0):.0f} → {sum(mid1):.0f})', sum(corner1) < 0.7 * sum(corner0) and abs(sum(mid1) - sum(mid0)) < 6)
        # whites / blacks
        await pg.locator('.look-row[data-key="vignette"] input').evaluate('(el) => { el.value = 0; el.dispatchEvent(new Event("input", { bubbles: true })); }')
        eye = lambda: patch(553 / 1280, 413 / 720, 567 / 1280, 427 / 720)
        w0, k0 = await patch(230 / 1280, 95 / 720, 290 / 1280, 185 / 720), await eye()
        await pg.locator('.look-row[data-key="whites"] input').evaluate('(el) => { el.value = -100; el.dispatchEvent(new Event("input", { bubbles: true })); }')
        await pg.locator('.look-row[data-key="blacks"] input').evaluate('(el) => { el.value = 100; el.dispatchEvent(new Event("input", { bubbles: true })); }'); await settle()
        w1, k1 = await patch(230 / 1280, 95 / 720, 290 / 1280, 185 / 720), await eye()
        check(f'whites − pulls the white card down ({sum(w0) / 3:.0f} → {sum(w1) / 3:.0f})', sum(w1) < sum(w0) - 12)
        check(f'blacks + lifts the black eyes ({sum(k0) / 3:.0f} → {sum(k1) / 3:.0f})', sum(k1) > sum(k0) + 12)
        # histogram over the picture
        check('histogram shows on the Look tab', await pg.is_visible('#lookScope'))
        await pg.click('#lookScope'); await settle()
        check('tap hides it to a chip', not await pg.is_visible('#lookScope') and await pg.is_visible('#lookScopeChip'))
        await pg.click('#lookScopeChip'); await settle()
        await pg.click('.dock-item[data-tab="tab-trim"]'); await settle()
        check('histogram hidden on other tabs', not await pg.is_visible('#lookScope') and not await pg.is_visible('#lookScopeChip'))
        await pg.click('.dock-item[data-tab="tab-look"]'); await settle()
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/look_v3_5_scope.png')
        # the export gets the same white balance: pick white again, colour mixer and wheels on, export, measure the card
        await pg.click('#btnLookReset'); await settle()
        await pg.click('#btnPickWhite'); await settle()
        r = await pg.evaluate('(() => { const r = document.getElementById("view").getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()')
        await pg.mouse.click(r[0] + r[2] * 130 / 1280, r[1] + r[3] * 140 / 720); await pg.wait_for_timeout(900)
        await pg.locator('.look-row[data-key="greenSat"] input').evaluate('(el) => { el.value = -60; el.dispatchEvent(new Event("input", { bubbles: true })); }'); await settle()
        prev = await card(); leafp = await patch(700 / 1280, 520 / 720, 900 / 1280, 560 / 720)
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        async with pg.expect_download(timeout=900000) as dl:
            await pg.click('#btnExportGo')
        path = await (await dl.value).path()
        import subprocess, numpy as np
        raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', '1.0', '-i', path, '-frames:v', '1', '-vf', 'scale=1280:720:in_color_matrix=bt709:in_range=tv,format=rgb24', '-f', 'rawvideo', '-'], capture_output=True).stdout
        fr = np.frombuffer(raw, np.uint8).reshape(720, 1280, 3).astype(float)
        ex = fr[95:185, 75:185].reshape(-1, 3).mean(0); exl = fr[520:560, 700:900].reshape(-1, 3).mean(0)
        check(f'exported grey card is grey ({[round(x) for x in ex]}, spread {spread(ex):.1f})', spread(ex) < 5)
        check(f'export matches the preview: card ({[round(x) for x in prev]} vs {[round(x) for x in ex]}), leaf ({[round(x) for x in leafp]} vs {[round(x) for x in exl]})',
              max(abs(a - b) for a, b in zip(prev, ex)) < 6 and max(abs(a - b) for a, b in zip(leafp, exl)) < 8)
        check(f'no page errors ({errs[:2]})', not errs)
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
    sys.exit(1 if fails else 0)

asyncio.run(main())
