"""Light the spider in the queue: each clip's own spider found and lit, no spider → lit as a whole picture and said so, an
edit with a tap in it reused, Stop while it's looking; then two clips of one spider joined, matched on the spider itself.
Usage: spider_queue.py outdir a.mp4 b.mp4 [no-spider.mp4]      (serve the repo at http://localhost:8765/app first)
a, b: a few seconds each from the same clip, in the same light. b is darkened by 0.8 stops first; joining has to undo that."""
import asyncio, json, os, subprocess, sys
import numpy as np, cv2
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
OUT, A, B = sys.argv[1:4]; os.makedirs(OUT, exist_ok=True); fails = []
S, Q, P = 'window.__macrocut.state', 'window.__macrocutBatch.state', 'window.__macrocutBatch.page'
def check(n, ok, x=''):
    print(('PASS ' if ok else 'FAIL ') + n + (f'  {x}' if x != '' else ''), flush=True)
    if not ok: fails.append(n)
dark = f'{OUT}/20261220_120000.mp4'; g = 2 ** (-0.8 / 2.2)
subprocess.check_call(['ffmpeg', '-v', 'error', '-y', '-i', B, '-an', '-vf', f"scale=out_range=tv,format=gbrp,lutrgb=r='val*{g}':g='val*{g}':b='val*{g}',scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-g', '30', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', dark])
bark = f'{OUT}/20261220_130000.mp4'; subprocess.check_call(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'gradients=s=1280x720:d=2:r=30:c0=0x6b5a44:c1=0x3b3226:x0=0:y0=0:x1=1280:y1=720:speed=0.00001', '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p', bark])
def mean(f):
    c, o = cv2.VideoCapture(f), []
    while True:
        ok, x = c.read()
        if not ok: return float(np.mean(o))
        o.append(cv2.cvtColor(cv2.resize(x, (320, 180)), 6).mean())
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']); c = await b.new_context(viewport={'width': 412, 'height': 915}, device_scale_factor=2, has_touch=True, accept_downloads=True, service_workers='block'); pg = await c.new_page(); errs, got = [], []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: got.append(d)); pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' and 'favicon' not in m.text else None)
        await pg.goto(f'http://localhost:8765/{os.environ.get("APP", "app")}/index.html'); await pg.wait_for_timeout(500)
        async def pick(fs): await pg.evaluate("document.getElementById('fileInput').value = ''"); await pg.set_input_files('#fileInput', fs); await pg.wait_for_function(f'{P}.items.length === {len(fs)} && !{Q}.securing && {P}.items.every(i => i.pic)', timeout=120000)
        async def set_all(fs):
            for n in range(len(fs)):
                if n: await pg.locator('.clip-tile').nth(n).click()
                await pg.locator('#clipLevel .pill-btn', has_text='Off').click()
                if not await pg.evaluate(f'{P}.active.cfg.spider'): await pg.click('#btnClipSpider')
        rows = lambda: pg.evaluate(f'{Q}.rows.map(r => [r.name, r.state, r.note, r.said, r.shift, r.fit, r.error])')
        await pick([A, dark, bark]); await set_all([A, dark, bark]); await pg.screenshot(path=f'{OUT}/1_set.png')
        check('Spider and Auto are one or the other', await pg.evaluate(f"(() => {{ document.getElementById('btnClipAuto').click(); const a = {{ ...{P}.active.cfg }}; document.getElementById('btnClipSpider').click(); const b = {P}.active.cfg; return a.auto && !a.spider && b.spider && !b.auto; }})()"))
        await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300); await pg.uncheck('#batchJoin'); await pg.locator('#batchRes .pill-btn', has_text='720p').click(); await pg.click('#btnBatchGo')
        await pg.wait_for_function(f"document.getElementById('batchList').innerText.includes('Finding the spider… ')", timeout=600000); await pg.screenshot(path=f'{OUT}/2_finding.png'); check('says how far it is', True)
        await pg.wait_for_function(f'!{Q}.running', timeout=2400000); await pg.wait_for_timeout(1000); R = await rows(); await pg.screenshot(path=f'{OUT}/3_done.png'); check('all three made', [r[1] for r in R] == ['done'] * 3 and len(got) == 3, R)
        check('no spider: lit as a whole picture, and says so', 'No spider' in (R[2][2] or ''), R[2][2])
        for d, n in zip(got, 'abc'): await d.save_as(f'{OUT}/made_{n}.mp4')
        lit = await pg.evaluate("(async () => { const s = await import('./js/store.js'), o = []; for (const r of window.__macrocutBatch.state.rows) { const p = await s.loadProject(r.key), f = await s.loadFinding(r.key); o.push([p.spot.on, p.spot.lift, f && f.i.length, f && f.tr === p.spot.tr]); } return o; })()"); check('each clip\'s light is saved with it', lit[0][0] and lit[1][0] and not lit[2][0] and lit[0][3] and lit[1][3], lit)
        # joined: the dark one has to come out like the other, judged on the spider
        await pg.click('#btnBatchClose'); await pick([A, dark]); 
        for n in (0, 1):
            await pg.locator('.clip-tile').nth(n).click() if n else None
            if await pg.evaluate(f'{P}.active.cfg.asIs'): await pg.click('#btnClipSpider')
            if not await pg.evaluate(f'{P}.active.cfg.spider'): await pg.click('#btnClipSpider')
        await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300); await pg.check('#batchJoin'); await pg.locator('#batchRes .pill-btn', has_text='720p').click(); await pg.evaluate(f'{Q}.rows = [{Q}.rows.find(r => r.name !== "20261220_120000.mp4"), {Q}.rows.find(r => r.name === "20261220_120000.mp4")]; {Q}.ref = {Q}.rows[0]')
        await pg.click('#btnBatchGo'); await pg.wait_for_function(f'{Q}.running'); await pg.wait_for_function(f'!{Q}.running', timeout=2400000); await pg.wait_for_timeout(1000); R = await rows(); check('joined', await pg.evaluate(f'!!{Q}.joined') and len(got) == 4, R)
        ev = (R[1][4] or {}).get('ev', 0); check('the darkened clip is brought back up by about 0.8 stops, on the spider', 0.35 < ev < 1.25, f'{ev:.2f}'); await got[3].save_as(f'{OUT}/joined.mp4')
        # Stop while it's looking
        await pg.click('#btnBatchClose'); await pg.evaluate("(async () => { const s = await import('./js/store.js'); for (const r of window.__macrocutBatch.state.rows) await s.deleteProject(r.key); })()"); await pick([A, dark]); await set_all([A, dark]); await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300); await pg.uncheck('#batchJoin'); await pg.click('#btnBatchGo')
        await pg.wait_for_function(f"document.getElementById('batchList').innerText.includes('Finding the spider… ')", timeout=600000); await pg.click('#btnBatchClose'); await pg.wait_for_function(f'!{Q}.running', timeout=30000); check('Stop while it looks: stops, nothing made', len(got) == 4 and all(r[1] == 'skipped' for r in await rows()), await rows())
        check('no errors', not errs, errs[:4]); await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}'); sys.exit(1 if fails else 0)
asyncio.run(main())
