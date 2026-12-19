"""Exports a clip as filmed (look Off, not steadied, normal speed) with flicker-stripe removal on and off, for
measuring with uv_measure.py. Usage: uv_plain.py clip.mp4 on.mp4 off.mp4"""
import asyncio, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, ON, OFF = sys.argv[1:4]
S = 'window.__macrocut.state'
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP); await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(800)
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.click('#btnStripesCheck')
        await pg.wait_for_function(f'{S}.analysis && !{S}.analysing', timeout=1800000); await pg.wait_for_timeout(1000)
        print('band', await pg.evaluate(f'JSON.stringify((({{F, nu, depth, gains, found}}) => ({{F, nu, depth, gains, found}}))({S}.analysis.band))'))
        await pg.click('#lookPresets .pill-btn[data-preset="off"]'); await pg.wait_for_timeout(300)
        for path, on in [(ON, True), (OFF, False)]:
            await pg.evaluate(f'{S}.deband.on = {"true" if on else "false"}')
            await pg.click('#btnExport'); await pg.wait_for_timeout(400)
            async with pg.expect_download(timeout=3600000) as dl: await pg.click('#btnExportGo')
            await (await dl.value).save_as(path); await pg.wait_for_timeout(400)
            print(path, (await pg.inner_text('#exportMsg'))[:120])
            await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
        print('errors', errs)
        await b.close()
asyncio.run(main())
