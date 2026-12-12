"""iNaturalist photo pack: after Find the sharpest shots, pick photos, type the species and place (date comes from the
clip), Save photos gives one JPEG per picked photo, 2048 px on the long side, named after the species, labelled in the
bottom-left corner only (and not labelled when unticked); species and date come back with the clip's edit, and the
place is remembered for the next clip.
usage: inat.py clip4k.mp4"""
import asyncio, os, sys, tempfile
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
    out = tempfile.mkdtemp()
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; dl = []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: dl.append(d))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.click('#btnStill'); await pg.wait_for_timeout(300)
        check('no iNaturalist panel before there are photos', not await pg.is_visible('#inatBox'))
        await pg.click('#btnFindBest')
        await pg.wait_for_function('document.querySelectorAll("#shotsGrid .shot").length >= 2 && /sharpest moments/.test(document.getElementById("shotsMsg").textContent)', timeout=900000)
        n = await pg.evaluate('document.querySelectorAll("#shotsGrid .shot").length')
        check('panel appears with the photos', await pg.is_visible('#inatBox'), f'{n} photos')
        date = await pg.input_value('#inatDate')
        check('date filled in from the clip', len(date) >= 6, date)
        check('share button only where the phone can share files', not await pg.is_visible('#btnInatShare') or await pg.evaluate('!!navigator.canShare'))
        picks = pg.locator('#shotsGrid .shot .pick')
        await picks.nth(0).click(); await picks.nth(1).click()
        check('picking marks the photos', await pg.evaluate('document.querySelectorAll("#shotsGrid .pick.on").length') == 2 and '2 photos' in await pg.inner_text('#btnInatSave'))
        await pg.fill('#inatSpecies', 'Maratus volans ♀'); await pg.fill('#inatPlace', 'Cairns QLD')
        check('typing a species ticks "write these on the photos"', await pg.is_checked('#inatLabelOn'))
        dl.clear(); await pg.click('#btnInatSave')
        await pg.wait_for_function('/Saved 2 photos/.test(document.getElementById("shotsMsg").textContent)', timeout=120000); await pg.wait_for_timeout(1000)
        names = [d.suggested_filename for d in dl]
        check('one JPEG per picked photo, named after the species', names == ['Maratus_volans_1.jpg', 'Maratus_volans_2.jpg'], names)
        paths = []
        for d in dl: fp = os.path.join(out, 'lab_' + d.suggested_filename); await d.save_as(fp); paths.append(fp)
        im = cv2.imread(paths[0])
        check('2048 px on the long side', im is not None and max(im.shape[:2]) == 2048, None if im is None else im.shape)
        await pg.uncheck('#inatLabelOn'); dl.clear(); await pg.click('#btnInatSave')
        await pg.wait_for_function('/Saved 2 photos/.test(document.getElementById("shotsMsg").textContent) && true', timeout=120000); await pg.wait_for_timeout(1500)
        fp = os.path.join(out, 'plain.jpg'); await dl[0].save_as(fp); plain = cv2.imread(fp)
        d = np.abs(im.astype(np.int16) - plain.astype(np.int16)).mean(axis=2)
        H, W = d.shape
        corner = d[int(H * 0.75):, :int(W * 0.45)].mean(); rest = d[:int(H * 0.6), :].mean()
        changed = (d > 25)
        ys, xs = np.nonzero(changed)
        check('label drawn in the bottom-left corner only', corner > 8 and rest < 1.5 and (len(xs) == 0 or (xs.max() < W * 0.55 and ys.min() > H * 0.7)), f'corner {corner:.1f}, rest {rest:.2f}, box x<{xs.max() if len(xs) else 0} y>{ys.min() if len(ys) else 0} of {W}x{H}')
        await pg.check('#inatLabelOn')
        await pg.wait_for_timeout(2500)   # the edit saves itself
        await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000); await pg.wait_for_timeout(1000)
        inat = await pg.evaluate(f'{S}.inat')
        check('species, date and label come back with the clip', inat and inat['species'] == 'Maratus volans ♀' and inat['date'] == date and inat['label'] is True, inat)
        check('place remembered', await pg.evaluate("localStorage.getItem('macrocut.inat.place')") == 'Cairns QLD')
        check('no page errors', not errs, errs[:3])
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)

asyncio.run(main())
