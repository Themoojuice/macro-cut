"""Export sizes named for where the video is going: YouTube 4K / YouTube fast 1440p / Reddit 1080p / Small 720p.
A 4K clip offers all four, each with a plain hint and a size estimate; a 720p clip only full size. Reddit exports at
1920×1080 with a 20 Mbps ceiling, YouTube fast at 2560×1440; the choice survives a reload.
usage: presets.py clip4k.mp4 clip720.mp4 [app_url]"""
import asyncio, json, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
C4K, C720 = sys.argv[1], sys.argv[2]
URL = sys.argv[3] if len(sys.argv) > 3 else 'http://localhost:8765/app/index.html'
ARGS = ['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu']
S = 'window.__macrocut.state'
DONE = 'document.getElementById("btnSave").style.display !== "none" || /failed|lost|stopped/i.test(document.getElementById("exportMsg").textContent)'
fails = []
def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
    if not ok: fails.append(name)

async def load(pg, clip, fresh=True):
    if fresh:
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")')
    await pg.reload()
    await pg.set_input_files('#fileInput', clip)
    await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
    await pg.evaluate(f'{S}.segments = [{{start: 0.2, end: 0.9}}]')
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)

async def pills(pg):
    return await pg.evaluate("[...document.querySelectorAll('#resGroup .pill-btn')].map(b => [b.dataset.res, b.textContent, b.classList.contains('active')])")

async def export(pg, res):
    await pg.click(f'#resGroup .pill-btn[data-res="{res}"]'); await pg.wait_for_timeout(200)
    hint = await pg.inner_text('#resHint')
    await pg.click('#btnExportGo')
    await pg.wait_for_function(DONE, timeout=1800000, polling=500)
    await pg.click('#btnDiag'); await pg.wait_for_timeout(1500)
    r = json.loads(await pg.evaluate('navigator.clipboard.readText()'))
    await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)
    return hint, r

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=ARGS)
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True, permissions=['clipboard-read', 'clipboard-write'])
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await load(pg, C4K)
        ps = await pills(pg)
        print('  4K clip:', ps)
        check('4K clip offers the four destinations', [x[0] for x in ps] == ['source', '1440', '1080', '720'] and [x[1] for x in ps] == ['YouTube 4K', 'YouTube fast · 1440p', 'Reddit · 1080p', 'Small · 720p'])
        check('full size chosen at first', ps[0][2])
        hint = await pg.inner_text('#resHint')
        check('hint: plain words, size and MB a minute', 'YouTube' in hint and '3840×2160' in hint and 'MB a minute' in hint, hint)
        hint, r = await export(pg, '1080')
        check('Reddit: 1920×1080 with a 20 Mbps ceiling', r['asked']['made'] == '1080' and r['asked']['w'] == 1920 and r['asked']['h'] == 1080 and r['out']['targetMbps'] <= 20, f"{r['asked']} target {r['out']['targetMbps']}")
        check('Reddit hint', 'Reddit' in hint and '1920×1080' in hint, hint)
        hint, r = await export(pg, '1440')
        check('YouTube fast: 2560×1440', r['asked']['w'] == 2560 and r['asked']['h'] == 1440 and r['out']['frames'] > 0, str(r['asked']))
        await load(pg, C4K, fresh=False)
        ps = await pills(pg)
        check('choice survives a reload', [x[0] for x in ps if x[2]] == ['1440'], str(ps))
        await load(pg, C720)
        ps = await pills(pg)
        print('  720p clip:', ps)
        check('720p clip: only full size (no upscaling)', [x[0] for x in ps] == ['source'] and ps[0][1] == 'Full size 720p', str(ps))
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)

asyncio.run(main())
