"""Even out brightness, end to end in the browser, on a clip whose exposure is ridden up and down by a known amount.
Usage: even_e2e.py clip.mp4 start secs outdir      (serve the repo at http://localhost:8765/app first)
clip.mp4: any well-lit spider clip that isn't on black. test/make_ride.py turns `secs` of it into the ridden clip."""
import asyncio, os, sys, json, subprocess, io
import numpy as np, cv2
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
SRC, T0, SECS, OUT = sys.argv[1:5]; os.makedirs(OUT, exist_ok=True)
S = 'window.__macrocut.state'; HERE = os.path.dirname(os.path.abspath(__file__)); fails = []
def check(name, ok, extra=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  {extra}' if extra else ''), flush=True)
    if not ok: fails.append(name)
RIDE, STEADY = f'{OUT}/ride.mp4', f'{OUT}/ride_steady.mp4'
subprocess.check_call([sys.executable, f'{HERE}/make_ride.py', SRC, T0, SECS, RIDE, f'{OUT}/truth.json'])
D = float(SECS)

def frames(f, step=5):
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', f, '-vf', 'scale=640:360:flags=area', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'], stdout=subprocess.PIPE)
    return np.frombuffer(p.stdout, np.uint8).reshape(-1, 360, 640, 3)[::step]
ref = frames(STEADY)
def off(v, a=0, b=1e9):
    """per frame: how far dark, middle and bright tones sit from the steadily exposed version, frames a…b seconds"""
    n = min(len(v), len(ref)); out = []
    for k in range(n):
        if not a <= k * 5 / 30 <= b: continue
        r = cv2.cvtColor(ref[k], cv2.COLOR_BGR2GRAY); d = cv2.cvtColor(v[k], cv2.COLOR_BGR2GRAY).astype(float) - r
        out.append([d[m].mean() if m.sum() > 2000 else np.nan for m in (r < 70, (r >= 70) & (r < 150), r >= 150)])
    return np.array(out)
def swing(v, a=0, b=1e9):
    o = off(v, a, b); return [float(np.nanpercentile(c, 97) - np.nanpercentile(c, 3)) if np.isfinite(c).sum() > 4 else 0. for c in o.T]
f1 = lambda v: ' / '.join(f'{x:.0f}' for x in v)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, accept_downloads=True); pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' and 'favicon' not in m.text else None)
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload(); await pg.wait_for_timeout(500)
        async def open_clip(f):
            await pg.set_input_files('#fileInput', f); await pg.wait_for_function(f'{S}.clip && {S}.previewInfo', timeout=60000); await pg.wait_for_timeout(1200)
        async def tab(t): await pg.click(f'.dock-item[data-tab="tab-{t}"]'); await pg.wait_for_timeout(250)
        async def even_box(): await pg.evaluate("document.getElementById('evenBox').scrollIntoView({block: 'center'})"); await pg.wait_for_timeout(150)
        async def seek(t): await pg.evaluate(f'window.__macrocut.seek({t})'); await pg.wait_for_timeout(900)
        async def view():
            c = cv2.imdecode(np.frombuffer(await pg.locator('#view').screenshot(), np.uint8), 1); return c
        async def export(name):
            await pg.click('#btnExport'); await pg.wait_for_timeout(500); summ = await pg.inner_text('#exportSummary')
            async with pg.expect_download(timeout=3600000) as dl: await pg.click('#btnExportGo')
            await (await dl.value).save_as(f'{OUT}/{name}'); await pg.wait_for_timeout(500)
            await pg.evaluate("document.getElementById('exportSheet').classList.remove('open')"); await pg.wait_for_timeout(400); return summ
        await open_clip(RIDE); await tab('look'); await pg.click('#lookPresets .pill-btn[data-preset="off"]'); await even_box()
        check('off to begin with, and explains itself', not await pg.is_checked('#evenOn') and 'goes up and down' in await pg.inner_text('#evenInfo'))
        await pg.click('#evenOn'); await pg.wait_for_function(f'{S}.analysis && {S}.analysis.ev && !{S}.analysing', timeout=900000); await pg.wait_for_timeout(1500); await even_box()
        info = await pg.inner_text('#evenInfo'); check('measured, on, and says how much', await pg.is_checked('#evenOn') and 'Evened out' in info, info)
        await pg.screenshot(path=f'{OUT}/1_on.png')
        # whole clip
        s = await export('whole.mp4'); check('export summary says so', 'brightness evened out' in s); check('riding the exposure isn\'t taken for flicker stripes', 'stripes' not in s, s)
        raw, v = frames(RIDE), frames(f'{OUT}/whole.mp4'); a, c = swing(raw), swing(v)
        check('whole clip: at least 70% of the swing gone in the middle tones, dark and bright better too', c[1] < 0.3 * a[1] and c[0] < 0.5 * max(a[0], 1) + 6 and c[2] < 0.5 * a[2], f'dark / middle / bright {f1(a)} → {f1(c)} of 255')
        # preview = export; ❖ = as filmed
        t = 0.44 * D; await seek(t); im = await view(); k = int(round(t * 30 / 5)); ex = cv2.cvtColor(v[k], 6).mean(); fl = cv2.cvtColor(raw[k], 6).mean(); pv = cv2.cvtColor(im, 6).mean()
        check('the preview shows what the export makes', abs(pv - ex) < 7, f'preview {pv:.0f}, export {ex:.0f}, as filmed {fl:.0f}')
        # match a moment
        lvl = lambda f: float(np.median(cv2.cvtColor(f, 6)))
        t2 = 0.25 * D; await seek(t2); await even_box(); await pg.click('#btnEvenMatch'); await pg.wait_for_timeout(700); info = await pg.inner_text('#evenInfo')
        check('Match this moment', 'Held at the level of' in info and await pg.evaluate(f'{S}.even.at') is not None, info)
        same = cv2.cvtColor(await view(), 6).mean(); fl2 = cv2.cvtColor(raw[int(round(t2 * 30 / 5))], 6).mean(); check('…that moment itself stays as filmed', abs(same - fl2) < 7, f'{same:.0f}, filmed {fl2:.0f}')
        await seek(t); br = cv2.cvtColor(await view(), 6).mean(); check('…and the dark stretch comes up to it', br > pv + 15, f'{pv:.0f} → {br:.0f}')
        await pg.screenshot(path=f'{OUT}/2_match.png')
        await pg.click('#btnUndo'); await pg.wait_for_timeout(900); check('one undo puts the usual level back', await pg.evaluate(f'{S}.even.at') is None and abs(cv2.cvtColor(await view(), 6).mean() - pv) < 4)
        await even_box(); await pg.click('#evenOn'); await pg.wait_for_timeout(500); o = cv2.cvtColor(await view(), 6).mean(); check('switched off: as filmed again, straight away', abs(o - fl) < 6, f'{o:.0f}, filmed {fl:.0f}')
        # just a section
        A, B = round(0.36 * D, 3), round(0.72 * D, 3)
        for x in (A, B): await seek(x); await tab('trim'); await pg.click('#btnSplit'); await pg.wait_for_timeout(500)
        await seek((A + B) / 2); await tab('look'); await even_box(); where = await pg.inner_text('#evenWhere'); await pg.click('#evenOn'); await pg.wait_for_timeout(700)
        st = await pg.evaluate(f'({{ whole: {S}.even.on, parts: {S}.segments.map(x => !!(x.even && x.even.on)), t: {S}.segments.map(x => x.end) }})')
        check('three parts: only the middle one is switched on', where.lower() == 'part 2' and st['parts'] == [False, True, False] and not st['whole'], json.dumps(st)); await pg.screenshot(path=f'{OUT}/3_section.png')
        await export('section.mp4'); v = frames(f'{OUT}/section.mp4'); e1, e2 = st['t'][0] + 0.2, st['t'][1] - 0.2
        i, j = swing(raw, e1, e2), swing(v, e1, e2); n = min(len(raw), len(v)); idx = [k for k in range(n) if k * 5 / 30 < e1 - 0.4 or k * 5 / 30 > e2 + 0.4]
        check('the section is levelled', j[1] < 0.35 * i[1], f'{f1(i)} → {f1(j)}'); d = max(abs(v[k].astype(float).mean() - raw[k].mean()) for k in idx); check('the rest is untouched', d < 2.5, f'worst {d:.1f} levels')
        await seek(0.5); await even_box(); check('playhead in another part: its switch is off', not await pg.is_checked('#evenOn') and (await pg.inner_text('#evenWhere')).lower() == 'part 1')
        # saved and reopened
        await pg.wait_for_timeout(1500); await pg.reload(); await pg.wait_for_timeout(700); await open_clip(RIDE)
        back = await pg.evaluate(f'({{ parts: {S}.segments.map(x => !!(x.even && x.even.on)), ev: !!({S}.analysis && {S}.analysis.ev) }})'); check('reopened: the section is still levelled, nothing to measure again', back['parts'] == [False, True, False] and back['ev'], json.dumps(back))
        # throw the rest away: what's left keeps its setting, and the switch still works on it
        for x in (0.3, None):
            if x is not None: await seek(x)
            await pg.evaluate(f'{S}.sel = {S}.segments.findIndex(s => !(s.even && s.even.on))'); await tab('trim'); await pg.click('#btnDelete'); await pg.wait_for_timeout(700)
        await tab('look'); await even_box(); one = await pg.evaluate(f'({{ n: {S}.segments.length, whole: {S}.even.on, own: !!{S}.segments[0].even }})')
        check('only the section left: still on, and now the whole clip\'s setting', one == {'n': 1, 'whole': True, 'own': False} and await pg.is_checked('#evenOn'), json.dumps(one))
        x1 = cv2.cvtColor(await view(), 6).mean(); await pg.click('#evenOn'); await pg.wait_for_timeout(500); check('…and the switch works', not await pg.evaluate(f'{S}.even.on'))
        # Auto light sees levelled frames
        await pg.click('#evenOn'); await pg.wait_for_timeout(400); await pg.click('#lookPresets .pill-btn[data-preset="natural"]'); await pg.click('#btnAutoLight'); await pg.wait_for_function("!document.getElementById('btnAutoLight').disabled", timeout=120000); await pg.wait_for_timeout(600)
        check('Auto light on top', 'Auto light' in await pg.inner_text('#toast') or 'Already well lit' in await pg.inner_text('#toast'), await pg.inner_text('#toast')); await pg.screenshot(path=f'{OUT}/4_auto.png')
        check('no page errors', not errs, str(errs[:3])); await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
