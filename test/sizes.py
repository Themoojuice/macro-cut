"""Export sizes: a 4K clip offers Full / 2560×1440 / 1920×1080 / 1280×720; 2560×1440 comes out at that size;
Smaller file aims at a much lower bitrate and comes out much smaller than Best quality at the same size; the sound
switch no longer says "only at normal speed"; the summary says "smaller file".
usage: sizes.py clip_4k.mp4 [app_url]"""
import asyncio, os, sys, json, subprocess, re
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'

def probe(path):
    j = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,bit_rate', '-of', 'json', path], capture_output=True, text=True).stdout)['streams'][0]
    return j['width'], j['height'], int(j['bit_rate'])

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        await ctx.grant_permissions(['clipboard-read', 'clipboard-write'], origin='http://localhost:8765')
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=120000)
        await pg.click('#btnExport'); await pg.wait_for_timeout(400)
        res = await pg.eval_on_selector_all('#resGroup .pill-btn', 'bs => bs.map(b => b.textContent)')
        print('   resolutions:', res)
        check('4K clip offers Full, 2560×1440, 1920×1080, 1280×720', res == ['Full 3840×2160', '2560×1440', '1920×1080', '1280×720'], str(res))
        lab = await pg.inner_text('label:has(#expAudio)')
        check('sound switch just says "Keep sound"', lab.strip() == 'Keep sound', repr(lab))
        async def export(name):
            await pg.click('#btnExportGo')
            await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=500)
            await pg.click('#btnCopyDetails'); await pg.wait_for_timeout(300)
            det = await pg.evaluate('navigator.clipboard.readText()')
            async with pg.expect_download() as dl: await pg.click('#btnSave')
            path = f'/tmp/sizes_{name}.mp4'; await (await dl.value).save_as(path)
            await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
            return path, det
        await pg.click('#resGroup .pill-btn:has-text("2560×1440")')
        path, det = await export('1440')
        w, h, _ = probe(path)
        check('2560×1440 export comes out 2560×1440', (w, h) == (2560, 1440), f'{w}×{h}')
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        await pg.click('#resGroup .pill-btn:has-text("1920×1080")')
        path_best, det_best = await export('1080best')
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        await pg.click('#sizeGroup .pill-btn[data-size="small"]')
        summ = await pg.inner_text('#exportSummary')
        check('summary says smaller file', 'smaller file' in summ, summ)
        path_small, det_small = await export('1080small')
        tb = float(re.search(r'target ([\d.]+)', det_best).group(1)); ts = float(re.search(r'target ([\d.]+)', det_small).group(1))
        print(f'   targets: best {tb} Mbps, smaller {ts} Mbps')
        check('Smaller file aims at ~1/3 of Best (1080p30: 4.7 vs 13.7 Mbps)', abs(ts - 4.7) < 0.2 and abs(tb - 13.7) < 0.2, f'{ts} vs {tb}')
        _, _, bb = probe(path_best); _, _, bs = probe(path_small)
        check('… and the file comes out much smaller', bs < 0.6 * bb, f'{bs / 1e6:.1f} vs {bb / 1e6:.1f} Mbps')
        # setting kept
        st = await pg.evaluate(f'{S}.exp.size')
        check('choice kept', st == 'small', st)
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
