"""Opening a clip doesn't wait for the working copy: with writes to the phone's storage slowed right down (the copy
takes ~30 s), the clip opens and plays within seconds; an export started straight away waits for the copy ("Getting
the clip ready for export… N%"), then finishes reading from the copy; opening another clip while a copy is running
stops it, and the working copy that ends up kept is the newest clip's.
usage: instant_open.py clip.mp4 other.mp4 [app_url]"""
import asyncio, os, sys, json, time
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OTHER = sys.argv[1], sys.argv[2]
URL = sys.argv[3] if len(sys.argv) > 3 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'
SLOW = """
(() => {   // the phone's storage, slowed right down: each written piece takes 1.5 s
  const P = window.FileSystemWritableFileStream && FileSystemWritableFileStream.prototype;
  if (!P) return;
  const w = P.write;
  P.write = async function (...a) { await new Promise(r => setTimeout(r, window.__slow === 0 ? 0 : 1500)); return w.apply(this, a); };
})();
"""
async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        await ctx.add_init_script(SLOW)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL)
        await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut"); navigator.storage.getDirectory().then(r => r.removeEntry("clips", { recursive: true })).catch(() => {})')
        await pg.reload()
        t0 = time.time()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=120000)
        t_open = time.time() - t0
        pct = await pg.evaluate(f'{S}.clip.copyPct')
        check('clip opens without waiting for the copy', t_open < 8, f'{t_open:.1f} s, copy at {pct}%')
        check('… the copy is still being made meanwhile', pct < 100 and await pg.evaluate(f'!{S}.clip.original'), f'{pct}%')
        c0 = await pg.inner_text('#curTime'); await pg.click('#btnPlay'); await pg.wait_for_timeout(1500); await pg.click('#btnPlay')
        c1 = await pg.inner_text('#curTime')
        check('… and plays', c0 != c1, f'{c0} → {c1}')
        # export straight away: waits for the copy
        print('   copy at', await pg.evaluate(f'{S}.clip.copyPct'), '% when the export starts')
        await pg.click('#btnExport'); await pg.wait_for_timeout(300); await pg.click('#btnExportGo'); await pg.wait_for_timeout(800)
        waiting = await pg.inner_text('#exportMsg')
        print('   export message while copying:', waiting)
        check('export waits for the copy and says so', 'Getting the clip ready for export' in waiting, waiting)
        await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=500)
        msg = await pg.inner_text('#exportMsg')
        check('export finishes', 'Saved' in msg, msg[:120])
        took_over = await pg.evaluate(f'!!{S}.clip.original && {S}.clip.copyPct === 100')
        meta = json.loads(await pg.evaluate('localStorage.getItem("macrocut.copy")') or 'null')
        check('… reading our copy (taken over when done)', took_over and meta and meta['name'] == os.path.basename(CLIP), json.dumps(meta))
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
        # another clip while a copy runs: the first copy stops, the newest is kept
        await pg.evaluate('navigator.storage.getDirectory().then(r => r.removeEntry("clips", { recursive: true })).catch(() => {}); localStorage.removeItem("macrocut.copy")')
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=120000)
        await pg.wait_for_timeout(1000)
        await pg.set_input_files('#fileInput', OTHER)
        await pg.wait_for_function(f'{S}.clip && {S}.clip.name === "{os.path.basename(OTHER)}" && !document.getElementById("btnPlay").disabled', timeout=120000)
        await pg.evaluate('window.__slow = 0')
        await pg.wait_for_function(f'{S}.clip.copyPct === 100 && !!{S}.clip.original', timeout=120000)
        await pg.wait_for_timeout(1500)
        files = await pg.evaluate('navigator.storage.getDirectory().then(async r => { const d = await r.getDirectoryHandle("clips"); const out = []; for await (const [n] of d.entries()) out.push(n); return out; })')
        meta = json.loads(await pg.evaluate('localStorage.getItem("macrocut.copy")') or 'null')
        check('opening another clip mid-copy: only the newest is kept', len(files) == 1 and os.path.basename(OTHER).replace('.', '.') in files[0] and meta['name'] == os.path.basename(OTHER), f'{files} / {meta and meta["name"]}')
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
