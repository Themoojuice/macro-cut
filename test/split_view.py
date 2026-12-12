"""◧ Split view: the picture left of the line without the look, right of it with it (same framing); the line can be
dragged; ❖ before/after still shows the whole original (and hides the line); off again: the look everywhere.
usage: split_view.py grey.mp4   (an even mid-grey clip, so the look's brightening shows clearly)"""
import asyncio, io, os, sys
import numpy as np, cv2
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
        ctx = await b.new_context(viewport={'width': 412, 'height': 915})
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        # a strong look: much brighter
        await pg.evaluate(f"{S}.look = {{ preset: 'natural', off: false, adj: {{ exposure: 1.5 }} }}")
        async def shot():
            await pg.evaluate('window.__macrocut.seek(1.0)'); await pg.wait_for_timeout(700)
            png = await pg.locator('#view').screenshot()
            im = cv2.imdecode(np.frombuffer(png, np.uint8), cv2.IMREAD_GRAYSCALE).astype(np.float32)
            return im
        def halves(im, f=0.5):   # away from the line, its grip and labels
            h, w = im.shape; band = im[int(h * 0.25):int(h * 0.75)]
            return band[:, int(w * 0.03):int(w * f) - 24].mean(), band[:, int(w * f) + 24:int(w * 0.97)].mean()
        full = await shot(); L0, R0 = halves(full)
        await pg.click('#btnCompare'); raw = await shot(); Lr, Rr = halves(raw); await pg.click('#btnCompare'); await pg.wait_for_timeout(300)
        await pg.click('#btnSplitView'); im = await shot(); L1, R1 = halves(im)
        print(f'  look everywhere: {L0:.0f}/{R0:.0f}; original: {Lr:.0f}/{Rr:.0f}; split: {L1:.0f}/{R1:.0f}')
        check('split: left half as the original, right half with the look', abs(L1 - Lr) < 4 and abs(R1 - R0) < 4 and L0 - Lr > 15, f'left {L1:.0f} vs original {Lr:.0f}; right {R1:.0f} vs look {R0:.0f}')
        check('the line shows', await pg.is_visible('#splitLine'))
        # drag the line to a quarter of the way
        r = await pg.locator('#view').bounding_box(); ln = await pg.locator('#splitLine .split-grip').bounding_box()
        await pg.mouse.move(ln['x'] + ln['width'] / 2, ln['y'] + ln['height'] / 2); await pg.mouse.down()
        await pg.mouse.move(r['x'] + r['width'] * 0.25, ln['y'] + ln['height'] / 2, steps=6); await pg.mouse.up()
        sp = await pg.evaluate(f'{S}.split')
        im = await shot(); L2, R2 = halves(im, 0.25)
        check('dragging moves the split', abs(sp - 0.25) < 0.03 and L2 < R2 - 15, f'split {sp:.2f}, left {L2:.0f} right {R2:.0f}')
        lx = (await pg.locator('#splitLine').bounding_box())
        check('line follows', abs(lx['x'] + lx['width'] / 2 - (r['x'] + r['width'] * 0.25)) < 4)
        await pg.click('#btnCompare'); await pg.wait_for_timeout(300)
        hidden = not await pg.is_visible('#splitLine'); await pg.click('#btnCompare'); await pg.wait_for_timeout(300)
        check('❖ before/after hides the line while showing the original', hidden)
        await pg.click('#btnSplitView'); im = await shot(); L3, R3 = halves(im)
        check('off again: the look everywhere', abs(L3 - L0) < 6 and abs(R3 - R0) < 6 and not await pg.is_visible('#splitLine'), f'{L3:.0f}/{R3:.0f}')
        check('no page errors', not errs, errs[:3])
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)
asyncio.run(main())
