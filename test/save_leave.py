"""An edit made just before leaving MacroCut is saved: switching apps (the page goes hidden) or opening another clip
within the 0.9 s save delay no longer loses the last change. Usage: save_leave.py clip.mp4 other.mp4"""
import asyncio, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OTHER = sys.argv[1], sys.argv[2]
S = 'window.__macrocut.state'
URL = 'http://localhost:8765/app/index.html'
EXPO = '[...document.querySelectorAll("#lookSliders .control-row")].find(r => r.textContent.trim().startsWith("Exposure")).querySelector("input")'

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f': {extra}' if extra else ''))
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        pg = await (await b.new_context(viewport={'width': 412, 'height': 915})).new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        async def open_clip(f):
            await pg.set_input_files('#fileInput', f)
            await pg.wait_for_function(f'{S}.clip && {S}.clip.file.name === "{os.path.basename(f)}" && !document.getElementById("btnPlay").disabled', timeout=60000)
            await pg.wait_for_timeout(1200)
        async def nudge(v):   # move Exposure as a finger would (input event), then leave at once
            await pg.click('.dock-item[data-tab="tab-look"]')
            await pg.evaluate(f'(() => {{ const i = {EXPO}; i.value = {v}; i.dispatchEvent(new Event("input", {{ bubbles: true }})); i.dispatchEvent(new Event("change", {{ bubbles: true }})); }})()')
        exp = lambda: pg.evaluate(f'{S}.look.adj && {S}.look.adj.exposure || 0')

        # 1. switch apps 0.1 s after the change
        await open_clip(CLIP)
        await nudge(40); await pg.wait_for_timeout(100)
        await pg.evaluate('''Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
                             document.dispatchEvent(new Event("visibilitychange"));''')
        await pg.wait_for_timeout(400)   # still inside the old 0.9 s delay
        await pg.goto('about:blank'); await pg.goto(URL); await pg.wait_for_timeout(800)
        await open_clip(CLIP)
        v = await exp()
        check('a change made just before switching apps comes back', abs(v - 0.4) < 0.02, f'exposure {v}')

        # 2. open another clip 0.1 s after the change
        await nudge(-30); await pg.wait_for_timeout(100)
        await open_clip(OTHER)
        await open_clip(CLIP)
        v = await exp()
        check('a change made just before opening another clip stays with its clip', abs(v + 0.3) < 0.02, f'exposure {v}')
        check('no page errors', not errs, str(errs[:2]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
asyncio.run(main())
