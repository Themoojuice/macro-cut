"""Export sizes named for where the video is going: YouTube 4K / YouTube fast 1440p / Reddit 1080p / Small 720p.
A 4K clip offers all four, each with a plain hint and a size estimate; a 720p clip only full size. Reddit exports at
1920×1080 with a 10 Mbps ceiling at strict size (file named …_reddit.mp4), YouTube fast at 2560×1440; after a bigger
export, "Also make a Reddit copy" makes the Reddit size without changing the size chosen; the choice survives a reload.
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
    await pg.evaluate(f'{S}.segments = [{{start: 0.2, end: 3.2}}]')
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)

async def pills(pg):
    return await pg.evaluate("[...document.querySelectorAll('#resGroup .pill-btn')].map(b => [b.dataset.res, b.textContent, b.classList.contains('active')])")

async def report(pg):
    await pg.click('#btnDiag'); await pg.wait_for_timeout(1500)
    return json.loads(await pg.evaluate('navigator.clipboard.readText()'))

async def reopen(pg):
    await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)

async def export(pg, res, close=True):
    await pg.click(f'#resGroup .pill-btn[data-res="{res}"]'); await pg.wait_for_timeout(200)
    hint = await pg.inner_text('#resHint')
    async with pg.expect_download(timeout=1800000) as dl:
        await pg.click('#btnExportGo')
    await pg.wait_for_function(DONE, timeout=1800000, polling=500)
    r = await report(pg); r['file'] = (await dl.value).suggested_filename
    if close: await reopen(pg)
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
        print('  Reddit out:', r['out'], r['file'])
        check('Reddit: 1920×1080 with a 10 Mbps ceiling', r['asked']['made'] == '1080' and r['asked']['w'] == 1920 and r['asked']['h'] == 1080 and r['out']['targetMbps'] <= 10, f"{r['asked']} target {r['out']['targetMbps']}")
        check('Reddit: strict size, and the file lands near the target', r['out']['size'] == 'constant' and r['out']['mbps'] <= 10 * 1.2, f"size {r['out']['size']}, {r['out']['mbps']} Mbps")
        check('Reddit: file named …_reddit.mp4', r['file'].endswith('_reddit.mp4'), r['file'])
        check('Reddit hint', 'Reddit' in hint and '1920×1080' in hint and 'MB a minute' in hint, hint)
        check('no Reddit copy offered after a Reddit export', await pg.evaluate('getComputedStyle(document.getElementById("btnReddit")).display') == 'none')
        hint, r = await export(pg, '1440', close=False)
        check('YouTube fast: 2560×1440, strict size (the normal setting), plain name', r['asked']['w'] == 2560 and r['asked']['h'] == 1440 and r['out']['frames'] > 0 and r['out']['size'] == 'constant' and not r['file'].endswith('_reddit.mp4'), f"{r['asked']} {r['out']['size']} {r['file']}")
        label = await pg.evaluate('(b => b.style.display !== "none" && b.textContent)(document.getElementById("btnReddit"))')
        check('after a bigger export: "Also make a Reddit copy" with a size', bool(label) and 'Reddit copy' in label and 'MB' in label, str(label))
        async with pg.expect_download(timeout=1800000) as dl:
            await pg.click('#btnReddit')
        await pg.wait_for_function(f'!document.getElementById("btnReddit").offsetParent && ({DONE})', timeout=1800000, polling=500)
        r = await report(pg); f = (await dl.value).suggested_filename
        print('  Reddit copy out:', r['out'], f)
        check('Reddit copy: 1920×1080, strict size, …_reddit.mp4', r['asked']['made'] == '1080' and r['asked']['w'] == 1920 and r['asked']['h'] == 1080 and r['out']['size'] == 'constant' and f.endswith('_reddit.mp4'), f"{r['asked']} {r['out']['size']} {f}")
        check('Reddit copy leaves the chosen size alone', await pg.evaluate(f'{S}.exp.res') == '1440')
        await reopen(pg)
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
