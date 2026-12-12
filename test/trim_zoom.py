"""Timeline zoom and focus snapping.
- Pinch (two real touch points) or ctrl + wheel zooms the timeline around the fingers / pointer; the parts, the
  playhead and tapping to seek all map through the visible window; "see all" goes back; seeking outside the window
  turns the page.
- With every frame scored for sharpness, a dragged start edge snaps (with a note in the bubble) to where a run of sharp
  frames begins and lets go further away; sliding up for fine control doesn't snap.
usage: trim_zoom.py clip.mp4   (about 30 s long)"""
import asyncio, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'
fails = []
def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (': ' + str(detail) if detail != '' else ''), flush=True)
    if not ok: fails.append(name)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        D = await pg.evaluate(f'{S}.clip.duration')
        box = await pg.locator('#track').bounding_box()
        X = lambda f: box['x'] + f * box['width']; Y = box['y'] + box['height'] * 0.6
        seg = lambda: pg.evaluate('(() => { const e = document.querySelector(".clip-segment"); return [parseFloat(e.style.left), parseFloat(e.style.width)]; })()')
        info = lambda: pg.evaluate('(() => { const b = document.getElementById("zoomInfo"); return b.style.display === "none" ? "" : b.textContent; })()')
        check('not zoomed at first', await info() == '' and abs((await seg())[1] - 100) < 0.5, await seg())

        # ctrl + wheel around the middle
        await pg.mouse.move(X(0.5), Y); await pg.keyboard.down('Control'); await pg.mouse.wheel(0, -400); await pg.keyboard.up('Control')
        await pg.wait_for_timeout(300)
        z = await info(); s = await seg()
        check('ctrl + wheel zooms in around the pointer', 'of' in z and 4 < float(z.split()[1]) < 9 and s[1] > 300 and s[0] < -100, f'{z} | part {s}')
        await pg.mouse.click(X(0.5), Y); await pg.wait_for_timeout(600)
        t = await pg.evaluate(f'{S}.mediaTime')
        check('tapping the middle of the zoomed timeline seeks to the middle of the view', abs(t - D / 2) < 0.4, f'{t:.2f} vs {D / 2:.2f}')
        await pg.click('#zoomInfo'); await pg.wait_for_timeout(300)
        check('"see all" goes back to the whole clip', await info() == '' and abs((await seg())[1] - 100) < 0.5)

        # pinch with two real touch points
        cdp = await ctx.new_cdp_session(pg)
        async def touch(kind, pts):
            await cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': Y, 'id': i} for i, x in pts]})
        a0, a1 = X(0.45), X(0.55)
        await touch('touchStart', [(1, a0)]); await touch('touchStart', [(1, a0), (2, a1)])
        for k in range(1, 9):
            sp = (a1 - a0) / 2 * (1 + k)
            await touch('touchMove', [(1, X(0.5) - sp), (2, X(0.5) + sp)]); await pg.wait_for_timeout(30)
        await touch('touchEnd', [])
        await pg.wait_for_timeout(300)
        z = await info()
        L = float(z.split()[1]) if z else D
        check('spreading two fingers zooms in about as far as they spread', z != '' and D / 14 < L < D / 6, f'{z} (spread ×9)')
        await pg.evaluate('window.__macrocut.seek(25)'); await pg.wait_for_timeout(800)
        lp = await pg.evaluate('parseFloat(document.getElementById("playhead").style.left)')
        check('seeking outside the view turns the page to show the playhead', 0 <= lp <= 100 and await info() != '', f'playhead at {lp:.0f}%')
        await pg.click('#zoomInfo'); await pg.wait_for_timeout(200)

        # focus snapping: frames 10–15 s sharp, the rest soft
        await pg.evaluate(f'''(() => {{ const s = {S}, n = s.clip.times.length, sharp = new Float32Array(n), ok = new Uint8Array(n).fill(1);
            for (let i = 0; i < n; i++) sharp[i] = s.clip.times[i] >= 10 && s.clip.times[i] < 15 ? 100 : 20;
            s.analysis = {{ sharp, ok }}; }})()''')
        await pg.evaluate('window.__macrocut.seek(9)'); await pg.wait_for_timeout(500); await pg.click('#btnStartHere'); await pg.wait_for_timeout(300)
        await pg.evaluate('window.__macrocut.seek(20)'); await pg.wait_for_timeout(500); await pg.click('#btnEndHere'); await pg.wait_for_timeout(300)
        await pg.mouse.move(X(0.5), Y); await pg.keyboard.down('Control'); await pg.mouse.wheel(0, -150); await pg.keyboard.up('Control'); await pg.wait_for_timeout(200)
        win = await pg.evaluate('(() => { const t = document.getElementById("zoomInfo").textContent; return t; })()')
        # map times through the view: read the part's box to find the start edge
        s = await seg(); w = s[1]
        tx = lambda tt: box['x'] + (s[0] + (tt - 9) / (20 - 9) * w) / 100 * box['width']
        start = lambda: pg.evaluate(f'{S}.segments[0].start')
        await pg.mouse.move(tx(9) + 2, Y); await pg.mouse.down()
        for tt in [9.2, 9.4, 9.6, 9.8, 9.93]:
            await pg.mouse.move(tx(tt), Y); await pg.wait_for_timeout(40)
        s1 = await start(); bub = await pg.inner_text('#trimBubble')
        check('start edge snaps to where focus arrives', abs(s1 - 10.0) < 0.02, f'{s1:.3f}')
        check('bubble says so', 'sharp from here' in bub, bub.replace('\n', ' ')[:80])
        for tt in [10.4, 10.8, 11.2]:
            await pg.mouse.move(tx(tt), Y); await pg.wait_for_timeout(40)
        s2 = await start()
        check('and lets go further away', abs(s2 - 11.2) < 0.3, f'{s2:.3f}')
        for tt in [10.6, 10.2, 10.08]:
            await pg.mouse.move(tx(tt), Y); await pg.wait_for_timeout(40)
        await pg.mouse.up(); await pg.wait_for_timeout(300)
        check('lifting while snapped leaves it exactly there', abs(await start() - 10.0) < 0.02, f'{await start():.3f}')
        # fine control (finger slid up above the timeline) doesn't snap
        await pg.mouse.move(tx(10) + 2, Y); await pg.mouse.down()
        await pg.mouse.move(tx(10) + 2, box['y'] - 120); await pg.wait_for_timeout(40)
        for k in range(1, 12):
            await pg.mouse.move(tx(10) + 2 - k * 3, box['y'] - 120); await pg.wait_for_timeout(30)
        s3 = await start(); await pg.mouse.up()
        check('fine control moves freely (no snap)', 9.0 < s3 < 9.99, f'{s3:.3f}')
        check('no page errors', not errs, errs[:3])
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)

asyncio.run(main())
