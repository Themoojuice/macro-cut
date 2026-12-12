"""New versions and carrying on: when a new version arrives while MacroCut is open, a bar offers to switch; tapping it
saves the edit, reloads, and opens the same clip again by itself with the edit. Opening MacroCut fresh offers "Carry on
with <clip>" (from the working copy, no picking). During an export the bar doesn't reload.
usage: update.py clip.mp4 SERVED_COPY_DIR URL
   SERVED_COPY_DIR: a writable copy of the app being served at URL (the test bumps its sw.js to make a new version)"""
import asyncio, os, sys, re
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, DIR, URL = sys.argv[1], sys.argv[2], sys.argv[3]
S = 'window.__macrocut.state'

def bump():
    p = os.path.join(DIR, 'sw.js'); s = open(p).read()
    m = re.search(r"macrocut-v(\d+)", s); n = int(m.group(1)) + 1
    open(p, 'w').write(s.replace(m.group(0), f'macrocut-v{n}')); return n

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.wait_for_function('navigator.serviceWorker.controller !== null', timeout=20000)
        check('no Carry on button before any clip', not await pg.is_visible('#btnCarryOn'))
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.click('.dock-item[data-tab="tab-trim"]')
        await pg.evaluate('(() => { const v = document.getElementById("video"); v.currentTime = 2.0; })()'); await pg.wait_for_timeout(600)
        await pg.click('#btnSplit'); await pg.wait_for_timeout(300)
        segs = await pg.evaluate(f'{S}.segments.length')
        check('edit made (split into 2 parts)', segs == 2, str(segs))
        # a new version arrives
        n = bump()
        await pg.evaluate('navigator.serviceWorker.getRegistration().then(r => r.update())')
        try: await pg.wait_for_selector('#updateBar', timeout=20000)
        except Exception:
            print('   debug:', await pg.evaluate("navigator.serviceWorker.getRegistration().then(r => [!!r.installing, !!r.waiting, r.active && r.active.state, !!document.getElementById('updateBar')])"), await pg.evaluate('caches.keys()'))
            raise
        check('update bar appears', await pg.is_visible('#updateBar'), await pg.inner_text('#updateBar'))
        async with pg.expect_navigation(timeout=30000): await pg.click('#updateBar')
        await pg.wait_for_function(f'window.__macrocut && {S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        ver = await pg.evaluate("caches.keys().then(k => k.find(x => /^macrocut-v/.test(x)))")
        segs = await pg.evaluate(f'{S}.segments.length'); name = await pg.evaluate(f'{S}.clip.name')
        check('after switching: new version running', ver == f'macrocut-v{n}', ver)
        check('… the same clip opened again by itself, with the edit', segs == 2 and name == os.path.basename(CLIP), f'{name}, {segs} parts')
        check('… and no bar', not await pg.is_visible('#updateBar'))
        # a fresh start: Carry on
        pg2 = await ctx.new_page(); pg2.on('pageerror', lambda e: errs.append(str(e)))
        await pg.close()
        await pg2.goto(URL); await pg2.wait_for_selector('#btnCarryOn', state='visible', timeout=15000)
        txt = await pg2.inner_text('#btnCarryOn')
        check('fresh start offers Carry on with the clip', os.path.basename(CLIP) in txt, txt)
        await pg2.click('#btnCarryOn')
        await pg2.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        segs = await pg2.evaluate(f'{S}.segments.length')
        check('… opens it with the edit', segs == 2, str(segs))
        # during an export the bar waits
        n = bump()
        await pg2.evaluate('navigator.serviceWorker.getRegistration().then(r => r.update())')
        await pg2.wait_for_selector('#updateBar', timeout=20000)
        await pg2.click('#btnExport'); await pg2.wait_for_timeout(300); await pg2.click('#btnExportGo'); await pg2.wait_for_timeout(1500)
        running = await pg2.evaluate("document.getElementById('btnExportCancel').textContent")
        await pg2.click('#updateBar', force=True); await pg2.wait_for_timeout(1500)
        still = await pg2.evaluate(f'!!{S}.clip') and await pg2.evaluate("document.getElementById('btnExportCancel').textContent") == 'Cancel'
        check('during an export the bar doesn\'t reload', running == 'Cancel' and still)
        await pg2.wait_for_function('document.getElementById("btnSave").style.display !== "none"', timeout=600000, polling=500)
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
