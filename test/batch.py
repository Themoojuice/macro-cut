"""Steady a batch: picking several clips opens the batch sheet (one clip still opens the editor) and copies them into
MacroCut at once, so the clips going away afterwards (Android taking back read access) doesn't matter; each clip is opened,
steadied and exported in turn and saves itself; a file that can't be opened is reported and skipped; each clip is
measured and steadied at the chosen level and look, none comes out shakier; export settings come back afterwards; Stop ends the batch after the current step.
Usage: batch.py broken.mp4 clipA.mp4 clipB.mp4 [more clips…]   (the first file must not be a video)"""
import asyncio, json, os, shutil, subprocess, sys, tempfile
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
import numpy as np
import cv2
BROKEN, CLIPS = sys.argv[1], sys.argv[2:]
S = 'window.__macrocut.state'
OUT = tempfile.mkdtemp(prefix='batch_')
BATCH_DIR = '(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("batch", { create: true }); const o = []; for await (const [n] of d.entries()) o.push(n); return o; })()'

def jitter(path, short=360):
    """Frame-to-frame global shift (phase correlation), minus its smooth trend: what's left is shake (px at 360p)."""
    cap = cv2.VideoCapture(path); prev = None; d = []
    while True:
        ok, f = cap.read()
        if not ok: break
        h, w = f.shape[:2]; k = short / min(h, w)
        g = cv2.cvtColor(cv2.resize(f, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
        g = g[g.shape[0] // 6: -g.shape[0] // 6, g.shape[1] // 6: -g.shape[1] // 6]   # centre, away from the edges
        if prev is not None: d.append(cv2.phaseCorrelate(prev, g)[0])
        prev = g
    p = np.cumsum(np.array(d), 0)
    if len(p) < 9: return 0.0
    trend = cv2.GaussianBlur(p.astype(np.float64), (1, 15), 4)
    return float(np.sqrt(((np.diff(p - trend, axis=0)) ** 2).sum(1).mean()))

async def main():
    fails = []
    def check(name, ok):
        print(('PASS ' if ok else 'FAIL ') + name)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; saved = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        async def on_dl(d):
            dst = os.path.join(OUT, d.suggested_filename); await d.save_as(dst); saved.append(dst)
        pg.on('download', lambda d: asyncio.ensure_future(on_dl(d)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.evaluate(f'{S}.exp.focus = "build"; {S}.exp.clean = true')   # must not leak into the batch, and must come back
        # several files -> batch sheet, nothing opened in the editor. Picked from a folder we empty later.
        pick = tempfile.mkdtemp(prefix='picked_')
        picked = [shutil.copy(f, pick) for f in [BROKEN] + CLIPS]
        await pg.set_input_files('#fileInput', picked); await pg.wait_for_timeout(600)
        check('several clips open the batch sheet', await pg.evaluate('document.getElementById("batchSheet").classList.contains("open")'))
        check('no clip opened in the editor yet', await pg.evaluate(f'!{S}.clip'))
        rows = await pg.evaluate('document.querySelectorAll(".batch-row").length')
        check(f'one row per file ({rows})', rows == len(CLIPS) + 1)
        looks = await pg.evaluate('[...document.querySelectorAll("#batchLook .pill-btn")].map(b => b.textContent)')
        check(f'no "like this clip" without a clip ({looks})', 'Like the clip on screen' not in looks)
        await pg.wait_for_function('!document.getElementById("btnBatchGo").disabled', timeout=120000)
        msgs = await pg.evaluate('[...document.querySelectorAll(".batch-msg")].map(e => e.textContent)')
        check(f'every clip copied into MacroCut before Go ({msgs})', all('ready' in m for m in msgs))
        copies = await pg.evaluate(BATCH_DIR)
        check(f'one private copy per clip ({len(copies)})', len(copies) == len(CLIPS) + 1)
        shutil.rmtree(pick)   # the phone takes back access to every picked file
        await pg.click('#batchRes .pill-btn >> text=Small · 720p')
        await pg.click('#batchLevel .pill-btn >> text=Max')
        await pg.click('#batchLook .pill-btn >> text=Spood pop')
        await pg.click('#btnBatchGo')
        await pg.wait_for_function('window.__macrocutBatch.state.running', timeout=10000)
        check('options hide while running, Close reads Stop', not await pg.is_visible('#batchOptions') and (await pg.inner_text('#btnBatchClose')) == 'Stop')
        await pg.wait_for_function('!window.__macrocutBatch.state.running', timeout=1800000)
        await pg.wait_for_timeout(1500)
        st = await pg.evaluate('window.__macrocutBatch.state.rows.map(r => [r.file.name, r.state, r.error || r.name || "", r.used || null])')
        for r in st: print('  ', r)
        check('the broken file is reported and skipped', st[0][1] == 'failed' and 'open' in st[0][2])
        check('every clip done', all(s == 'done' for _, s, _, _ in st[1:]))
        check('every clip measured, steadied at Max with Spood pop', all(u and u['measured'] and u['level'] == 'max' and u['preset'] == 'pop' and not u['off'] and u['zoomIn'] > 0 for _, _, _, u in st[1:]))
        check(f'each finished video saved itself ({len(saved)})', len(saved) == len(CLIPS))
        check('title says done', (await pg.inner_text('#batchTitle')).startswith(f'Done: {len(CLIPS)} of {len(CLIPS) + 1}'))
        await pg.screenshot(path='/tmp/batch_done.png')
        check('export settings come back', await pg.evaluate(f'{S}.exp.focus === "build" && {S}.exp.clean === true'))
        left = await pg.evaluate(BATCH_DIR)
        check(f'copies deleted as the batch went, except the clip left open ({left})', len(left) == 1 and left[0] == await pg.evaluate(f'{S}.clip.file.privateCopy'))
        check('last clip open with the batch settings', await pg.evaluate(f'{S}.stab.on && {S}.stab.level === "max" && {S}.look.preset === "pop" && !!{S}.analysis'))
        shake = []
        for src, out in zip(CLIPS, sorted(saved, key=lambda s: [os.path.splitext(os.path.basename(c))[0] in s for c in CLIPS].index(True))):
            vinfo = lambda f: json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration', '-of', 'json', f]))['streams'][0]
            o = vinfo(out); w, h, dur = o['width'], o['height'], float(o['duration']); sdur = float(vinfo(src)['duration'])
            j0, j1 = jitter(src), jitter(out)
            print(f'   {os.path.basename(out)}: {w}x{h}, {dur:.2f} s (clip {sdur:.2f} s), shake {j0:.2f} -> {j1:.2f} px')
            check(f'{os.path.basename(src)}: 720p, whole clip', min(w, h) == 720 and abs(dur - sdur) < 0.2)
            shake.append((j0, j1))
        # (this shake measure is noisy on soft backgrounds and fooled by repeated frames, so only: none shakier. A batch
        # export of a clip matched the same clip exported by hand at 43.6 dB PSNR, i.e. the same video.)
        check(f'no export shakier than its clip', all(j1 <= j0 * 1.05 for j0, j1 in shake))
        # Share all / Save again
        check('Save again buttons on finished rows', await pg.evaluate('document.querySelectorAll(".batch-save").length') == len(CLIPS))
        await pg.click('#btnBatchClose'); await pg.wait_for_timeout(300)
        check('Close shuts the sheet', not await pg.evaluate('document.getElementById("batchSheet").classList.contains("open")'))
        # Stop: second batch, stopped while the first clip is being measured
        await pg.set_input_files('#fileInput', CLIPS[:2]); await pg.wait_for_timeout(500)
        check('"like the clip on screen" offered and chosen when a clip is open', await pg.evaluate('document.querySelector("#batchLook .pill-btn.active").textContent') == 'Like the clip on screen')
        await pg.wait_for_function('!document.getElementById("btnBatchGo").disabled', timeout=120000)
        await pg.click('#btnBatchGo')
        await pg.wait_for_function('window.__macrocutBatch.state.rows[0].state === "measuring" || window.__macrocutBatch.state.rows[0].state === "rendering"', timeout=120000)
        await pg.click('#btnBatchClose')
        await pg.wait_for_function('!window.__macrocutBatch.state.running', timeout=600000)
        st2 = await pg.evaluate('window.__macrocutBatch.state.rows.map(r => r.state)')
        check(f'Stop ends the batch ({st2})', st2[-1] == 'skipped' and len(saved) <= len(CLIPS) + 1)
        await pg.click('#btnBatchClose')
        # one clip still opens the editor
        await pg.set_input_files('#fileInput', CLIPS[0]); await pg.wait_for_function(f'{S}.clip && {S}.clip.file.name === "{os.path.basename(CLIPS[0])}"', timeout=60000)
        check('one clip opens the editor, no batch sheet', not await pg.evaluate('document.getElementById("batchSheet").classList.contains("open")'))
        await pg.wait_for_timeout(500)
        check('opening a clip on its own clears the batch copies', await pg.evaluate(BATCH_DIR) == [])
        await pg.screenshot(path=os.environ.get('SHOT', '/tmp/batch_shot.png'))
        check('no page errors', not errs); print('  errors:', errs)
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
asyncio.run(main())
