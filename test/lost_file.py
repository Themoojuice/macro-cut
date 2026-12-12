"""Opening reads the clip where it is (no whole-clip copy), and an export first copies just the bytes it needs, so the
phone taking back read access to the picked video mid-export can't stop it. Also: whole-clip copies left by older
versions are deleted on opening; losing access before an export says how to get it back (open the same clip again:
the edit comes back) and that works.
usage: lost_file.py clip.mp4   (at least ~25 s long, so the part copied is clearly smaller than the clip)"""
import asyncio, os, sys, shutil, tempfile
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
SRC = sys.argv[1]
S = 'window.__macrocut.state'
DONE = 'document.getElementById("btnSave").style.display !== "none" || /failed|lost|stopped/i.test(document.getElementById("exportMsg").textContent)'
OPFS = '(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("clips", { create: true }); const o = []; for await (const [n, h] of d.entries()) o.push([n, (await h.getFile()).size]); return o; })()'
HOOK = '''window.__macrocutTest = { afterCopy: async () => { window.__copied = true; while (!window.__go) await new Promise(r => setTimeout(r, 50)); } }; window.__copied = false; window.__go = false;'''

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + str(detail) if detail != '' else ''))
        if not ok: fails.append(name)
    tmp = tempfile.mkdtemp(); clip = os.path.join(tmp, 'spood.mp4'); shutil.copy2(SRC, clip); size = os.path.getsize(clip)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; downloads = []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: downloads.append(d))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        # an old whole-clip copy, as older versions left behind
        await pg.evaluate('(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("clips", { create: true }); const w = await (await d.getFileHandle("123_0_old_whole_copy.mp4", { create: true })).createWritable(); await w.write(new Uint8Array(5e6)); await w.close(); })()')
        await pg.set_input_files('#fileInput', clip)
        await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(1000)
        check('no copy made on opening; old whole-clip copy deleted', await pg.evaluate(OPFS) == [], await pg.evaluate(OPFS))
        await pg.evaluate(f'{S}.segments = [{{start: 10, end: 12}}]')
        await pg.click('.dock-item[data-tab="tab-stab"]'); await pg.evaluate('window.__macrocut.setStabOn(true)')
        await pg.wait_for_function(f'{S}.analysis && !{S}.analysing', timeout=300000)
        check('stabilise measured from the clip itself', True)
        # 1. access lost mid-export, right after the copy is made
        await pg.evaluate(HOOK)
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function('window.__copied', timeout=120000)
        copies = await pg.evaluate(OPFS)
        check('export copied only the part it needs', len(copies) == 1 and 0 < copies[0][1] < size * 0.6, f'{copies} of {size} bytes')
        os.remove(clip)   # the phone takes the file back
        await pg.evaluate('window.__go = true')
        await pg.wait_for_function(DONE, timeout=600000)
        msg = await pg.inner_text('#exportMsg'); print('  ', msg[:160])
        check('export finishes after the phone took the file back', 'Saved to your phone' in msg and len(downloads) == 1)
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(3000)
        toast = await pg.inner_text('#toast') if await pg.query_selector('#toast') else ''
        check('preview says how to get the clip back', 'open the same clip again' in toast, toast[:140])
        # exporting the same part again still works: it reads the copy already made
        await pg.evaluate('window.__macrocutTest = null')
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function(DONE, timeout=600000)
        msg = await pg.inner_text('#exportMsg')
        check('the same part exports again from its copy, with no access to the clip', 'Saved to your phone' in msg and len(downloads) == 2, msg[:100])
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
        # 2. a different part, with no access: it says how to get the clip back, and that works
        await pg.evaluate(f'{S}.segments = [{{start: 20, end: 22}}]')
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function(DONE, timeout=600000)
        msg = await pg.inner_text('#exportMsg'); print('  ', msg[:160])
        check('export without access says: open the same clip again', 'open the same clip again' in msg, msg[:120])
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
        shutil.copy2(SRC, clip)   # same name, size and date: the same clip
        await pg.set_input_files('#fileInput', clip)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000); await pg.wait_for_timeout(1500)
        segs = await pg.evaluate(f'{S}.segments.map(x => [x.start, x.end])')
        check('the edit comes back on opening it again', segs == [[20, 22]], segs)
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function(DONE, timeout=600000)
        msg = await pg.inner_text('#exportMsg')
        check('and the export works', 'Saved to your phone' in msg and len(downloads) == 3, msg[:100])
        check('one copy kept at most', len(await pg.evaluate(OPFS)) <= 1)
        check('no page errors', not errs, errs[:3])
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
    sys.exit(1 if fails else 0)
asyncio.run(main())
