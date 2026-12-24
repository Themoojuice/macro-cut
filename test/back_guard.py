"""Back doesn't lose a video that's being made: while an export runs, Back stays in MacroCut (the export carries on and
a note says why), and leaving any other way asks "Leave site?" first; once the export ends (done or cancelled) Back
works normally again. The same holds across a batch.
Usage: back_guard.py clip.mp4 small1.mp4 small2.mp4   (clip.mp4 long enough to take a few seconds to export)"""
import asyncio, json, os, subprocess, sys, tempfile
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, SMALL = sys.argv[1], sys.argv[2:4]
S = 'window.__macrocut.state'
APP = 'http://localhost:8765/app/index.html'
OUT = tempfile.mkdtemp(prefix='backguard_')
SPARE = '!!(history.state && history.state.macrocutSpare)'
PCT = 'parseInt((document.getElementById("exportMsg").textContent.match(/^Rendering .*?(\\d+)%/) || [0, -1])[1])'   # render progress, not the copy step's
BLOCKS = '(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()'

async def main():
    fails = []
    def check(name, ok):
        print(('PASS ' if ok else 'FAIL ') + name)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; saved = []; dialogs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        async def on_dl(d):
            dst = os.path.join(OUT, d.suggested_filename); await d.save_as(dst); saved.append(dst)
        pg.on('download', lambda d: asyncio.ensure_future(on_dl(d)))
        async def on_dialog(d):
            dialogs.append(d.type); await d.dismiss()   # "Stay"
        pg.on('dialog', lambda d: asyncio.ensure_future(on_dialog(d)))
        # a page to go Back to, like the tab's previous page on the phone
        await pg.goto('http://localhost:8765/app/README.md')
        await pg.goto(APP); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(500)
        await pg.evaluate('window.__sameDoc = 1')   # gone if the page is ever reloaded or left
        len0 = await pg.evaluate('history.length')
        check('before an export: nothing held, Back free', not await pg.evaluate(SPARE) and not await pg.evaluate(BLOCKS))

        # ── 1. Back mid-export ──
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function(f'{PCT} >= 5', timeout=300000)
        check('export running: a spare history entry is in place', await pg.evaluate(SPARE) and await pg.evaluate('history.length') == len0 + 1)
        check('export running: leaving asks first', await pg.evaluate(BLOCKS))
        p0 = await pg.evaluate(PCT)
        await pg.evaluate('history.back()'); await pg.wait_for_timeout(800)
        check('Back: still the same MacroCut page', await pg.evaluate('window.__sameDoc === 1') and pg.url == APP)
        check('Back: the note says why', await pg.is_visible('#guardNote') and 'Back is switched off' in await pg.inner_text('#guardNote'))
        check('Back: a new spare entry is in place for the next press', await pg.evaluate(SPARE))
        await pg.evaluate('history.back()'); await pg.wait_for_timeout(800)
        check('Back again: still here', await pg.evaluate('window.__sameDoc === 1'))
        await pg.wait_for_timeout(2500)
        p1 = await pg.evaluate(PCT)
        check(f'the export kept going ({p0}% → {p1}%)', p1 > p0 or await pg.is_visible('#btnSave'))
        # leaving another way (here: going to another address) asks "Leave site?"; answering Stay keeps the export
        if await pg.evaluate('!!window.__macrocut && !document.getElementById("btnSave").offsetParent'):
            await pg.evaluate('document.body.click()')   # Chrome only asks pages the person has touched
            await pg.evaluate('setTimeout(() => { location.href = "about:blank"; }, 0)'); await pg.wait_for_timeout(1500)
            check(f'leaving by address asks "Leave site?" ({dialogs})', 'beforeunload' in dialogs)
            check('Stay: still here', await pg.evaluate('window.__sameDoc === 1'))
        await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || document.getElementById("exportMsg").textContent.includes("failed")', timeout=900000)
        await pg.wait_for_timeout(1500)
        msg = await pg.inner_text('#exportMsg')
        check('export finished and saved', 'Saved to your phone' in msg and len(saved) == 1)
        if saved:
            info = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,duration,nb_frames', '-of', 'json', saved[0]]))['streams']
            v = [s for s in info if s['codec_type'] == 'video'][0]
            check(f'the video is whole ({v.get("nb_frames")} frames, {v.get("duration")} s)', abs(float(v['duration']) - 8) < 0.3)
        check('done: spare entry gone, history back to how it was', not await pg.evaluate(SPARE) and await pg.evaluate('history.length') == len0 + 1)
        check('done: leaving no longer asks', not await pg.evaluate(BLOCKS))

        # ── 2. Cancel releases it too ──
        await pg.click('#btnExportCancel')   # Close
        await pg.click('#btnExport'); await pg.click('#btnExportGo')
        await pg.wait_for_function(f'{PCT} >= 1', timeout=300000)
        check('second export: held again', await pg.evaluate(SPARE) and await pg.evaluate(BLOCKS))
        await pg.click('#btnExportCancel')
        for _ in range(60):   # the export winds down and the preview reloads first (~2 s here)
            if not await pg.evaluate(SPARE) and not await pg.evaluate(BLOCKS): break
            await pg.wait_for_timeout(250)
        check('cancelled: nothing held', not await pg.evaluate(SPARE) and not await pg.evaluate(BLOCKS))

        # ── 3. after it all, Back leaves normally (one press, no dead press) ──
        await pg.click('#btnExportCancel')   # Close the sheet
        await pg.evaluate('history.back()'); await pg.wait_for_timeout(1500)
        check(f'Back afterwards leaves MacroCut in one press ({pg.url})', pg.url.endswith('README.md'))

        # ── 4. a batch holds the page from start to end ──
        await pg.goto(APP); await pg.wait_for_timeout(800); saved.clear()
        await pg.set_input_files('#fileInput', SMALL); await pg.wait_for_timeout(600)
        await pg.wait_for_function('window.__macrocutBatch.page.items.length && !window.__macrocutBatch.state.securing', timeout=120000); await pg.click('#btnClipsNext')
        await pg.click('#batchRes .pill-btn >> text=Small · 720p')
        await pg.click('#btnBatchGo')
        await pg.wait_for_function('window.__macrocutBatch.state.running', timeout=10000)
        await pg.evaluate('window.__sameDoc = 2')
        check('batch running: held', await pg.evaluate(SPARE) and await pg.evaluate(BLOCKS))
        await pg.wait_for_function('window.__macrocutBatch.state.rows.some(r => r.state === "rendering")', timeout=600000)
        await pg.evaluate('history.back()'); await pg.wait_for_timeout(800)
        check('batch: Back stays, and the note is about the batch', await pg.evaluate('window.__sameDoc === 2') and 'clips are still being made' in await pg.inner_text('#guardNote'))
        # between clips (one export ended, the next not started) it stays held
        seen_free = await pg.evaluate(f'''new Promise(res => {{
          let free = false; const t = setInterval(() => {{
            if (!window.__macrocutBatch.state.running) {{ clearInterval(t); res(free); return; }}
            if (!({BLOCKS}) && window.__macrocutBatch.state.running) free = true;
          }}, 50); }})''')
        check('batch: held the whole way, between clips too', not seen_free)
        await pg.wait_for_timeout(1500)
        st = await pg.evaluate('window.__macrocutBatch.state.rows.map(r => r.state)')
        check(f'batch: every clip done ({st}, {len(saved)} saved)', all(s == 'done' for s in st) and len(saved) == len(SMALL))
        check('batch done: nothing held', not await pg.evaluate(SPARE) and not await pg.evaluate(BLOCKS))
        await pg.screenshot(path='/tmp/back_guard.png')
        check('no page errors', not errs); print('  errors:', errs)
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
asyncio.run(main())
