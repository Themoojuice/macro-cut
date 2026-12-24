"""Several clips at once: a folder's clips show as pictures; tapping one queues it with the last settings; the bar sets each
clip its own way; the run gives every clip exactly its settings, saves into the folder's MacroCut folder and checks it, skips a
broken file; a hand-made edit is kept; a run cut short (page closed) carries on with what's left; Stop works; clips picked
one by one still work after the phone takes them back.
Usage: make_clips.py dir; batch.py dir      (serve the repo at http://localhost:8765/app first)"""
import asyncio, glob, json, os, shutil, subprocess, sys, tempfile
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
import numpy as np, cv2, base64
SRC = sys.argv[1]; OUT = tempfile.mkdtemp(prefix='batch_'); SHOTS = os.environ.get('SHOTS', '/tmp/q'); fails = []
A, B_, C, D, BAD = '20261220_101010', '20261221_111111', '20261223_180302', '20261223_190000', '20261222_120000'
S, Q, P = 'window.__macrocut.state', 'window.__macrocutBatch.state', 'window.__macrocutBatch.page'
def check(name, ok, extra=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  {extra}' if extra != '' else ''), flush=True)
    if not ok: fails.append(name)
def frames(f):
    c = cv2.VideoCapture(f); o = []
    while True:
        ok, x = c.read()
        if not ok: return np.array(o)
        o.append(cv2.resize(x, (640, 360), interpolation=cv2.INTER_AREA))
def jitter(v):
    g = [cv2.cvtColor(x, 6)[60:-60, 100:-100].astype(np.float32) for x in v]; d = np.array([cv2.phaseCorrelate(a, b)[0] for a, b in zip(g, g[1:])]); return float(np.sqrt((d ** 2).sum(1).mean()))
light = lambda v: [float(cv2.cvtColor(x, 6).mean()) for x in v]
fine = lambda v: float(np.mean([cv2.Laplacian(cv2.cvtColor(x, 6), cv2.CV_32F).std() / (light([x])[0]) for x in v[::10]]))
FOLDER = """window.__folder = async files => { const r = await navigator.storage.getDirectory(), d = await r.getDirectoryHandle('Camera', { create: true });
  for (const [n, b] of files) { const h = await d.getFileHandle(n, { create: true }), w = await h.createWritable(); await w.write(Uint8Array.from(atob(b), c => c.charCodeAt(0))); await w.close(); } };
  window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Camera');"""
MADE = "(async () => { const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('Camera')).getDirectoryHandle('MacroCut', { create: true }), o = []; for await (const h of d.values()) { const b = new Uint8Array(await (await h.getFile()).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 30000) s += String.fromCharCode(...b.subarray(i, i + 30000)); o.push([h.name, btoa(s)]); } return o; })()"

async def main():
    async with async_playwright() as p:
        br = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await br.new_context(viewport={'width': 412, 'height': 915}, device_scale_factor=2, has_touch=True, accept_downloads=True); await ctx.add_init_script(FOLDER)
        pg = await ctx.new_page(); errs = []; saved = []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: saved.append(d.suggested_filename))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.wait_for_timeout(500)
        await pg.evaluate('f => window.__folder(f)', [[os.path.basename(f), base64.b64encode(open(f, 'rb').read()).decode()] for f in sorted(glob.glob(f'{SRC}/*.mp4'))])
        async def shot(n): await pg.screenshot(path=f'{SHOTS}/{n}.png')
        tile = lambda n: pg.locator(f'.clip-tile[aria-label="{n}.mp4"]')
        cfg = lambda n: pg.evaluate(f'n => {P}.items.find(i => i.name === n + ".mp4").cfg', n)
        async def slide(id, v): await pg.evaluate('([i, v]) => { const e = document.getElementById(i); e.value = v; e.dispatchEvent(new Event("input")); }', [id, v])
        lvl = lambda t: pg.locator('#clipLevel .pill-btn', has_text=t).click()
        # a clip edited by hand first: trimmed, slowed
        await pg.set_input_files('#fileInput', f'{SRC}/{A}.mp4'); await pg.wait_for_function(f'{S}.clip && {S}.previewInfo', timeout=60000)
        await shot('0_first')
        await pg.click('#btnClips'); await shot('1_start'); await pg.click('#btnClipsChoose')
        await pg.wait_for_function(f'{P}.items.length === 5 && {P}.items.every(i => i.pic || i.noPic)', timeout=60000)
        order = await pg.evaluate(f'{P}.items.map(i => i.name.slice(0, 15))'); check('newest first', order == sorted(order, reverse=True)); await shot('2_grid')
        check('lengths shown, broken clip named', (await tile(C).locator('.len').inner_text()) in ('0:02', '0:03') and BAD in await tile(BAD).inner_text())
        # each its own way
        await tile(C).click(); await lvl('Max'); await slide('clipSharpen', 80); await pg.click('#btnClipEven'); await shot('3_set')
        await tile(D).click(); c = await cfg(D); check('the next one starts with the same settings', c['level'] == 'max' and c['even'] and abs(c['look']['adj']['cas'] - .8) < 1e-6)
        await pg.click('#btnClipEven'); await pg.click('#btnClipAuto'); await lvl('Off'); await slide('clipSharpen', 0)
        await tile(B_).click(); await pg.click('#btnClipAuto'); await lvl('Medium'); await slide('clipExposure', -40); await tile(BAD).click()
        check('changing one leaves the others alone', (await cfg(C))['level'] == 'max' and (await cfg(D))['level'] == 'off' and not (await cfg(D))['look']['adj'])
        await shot('4_all')
        await tile(BAD).click(); check('a second tap takes it out', await cfg(BAD) is None); await tile(BAD).click()
        await tile(A).click(); await pg.wait_for_timeout(500); await pg.click('#btnClipPlay'); await pg.wait_for_timeout(500); check('plays in place', await pg.evaluate('!!document.querySelector(".clip-tile video") && !document.querySelector(".clip-tile video").paused')); await pg.click('#btnClipPlay')
        await pg.click('#btnClipEdit'); await pg.wait_for_function(f'{S}.clip && {S}.clip.name.startsWith("{A}") && {S}.previewInfo', timeout=60000); await pg.wait_for_timeout(800)
        await pg.evaluate(f'{S}.segments = [{{ start: 0.5, end: 1.5 }}]; window.__macrocut.setSpeed(0.5)'); await pg.click('#btnClips'); await pg.wait_for_timeout(700)
        check('a hand-made edit is kept as it is', (await cfg(A))['asIs'] and await pg.is_visible('#btnClipAsIs')); await shot('5_asis')
        # run
        await pg.click('#btnClipsNext'); await pg.wait_for_timeout(400); await shot('6_ready'); await pg.click('#btnBatchGo')
        await pg.wait_for_function(f'{Q}.rows.some(r => r.state === "rendering")', timeout=300000); await shot('7_running')
        # the page dies partway: what's left carries on
        await pg.wait_for_function(f'{Q}.rows.filter(r => r.state === "done").length === 2 && {Q}.rows.some(r => r.state !== "done" && r.state !== "waiting")', timeout=900000)
        first = await pg.evaluate(f'{Q}.rows.map(r => [r.name.slice(0, 15), r.used, r.savedIn, r.note])')
        await pg.close(run_before_unload=False); pg = await ctx.new_page(); pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: saved.append(d.suggested_filename))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.wait_for_timeout(900); t = await pg.inner_text('#btnClips2'); check('first screen offers to carry on', '3 clips' in t, t); await shot('8_carry')
        await pg.click('#btnClips2'); await pg.wait_for_timeout(400); await pg.click('#btnClipsAgain'); await pg.wait_for_selector('#batchSheet.open')
        check('with only what was left', await pg.evaluate(f'{Q}.rows.map(r => r.name.slice(0, 15))') == [BAD, B_, A])
        await pg.click('#btnBatchGo'); await pg.wait_for_function(f'{Q}.running'); await pg.wait_for_function(f'!{Q}.running', timeout=900000); await pg.wait_for_timeout(500); await shot('9_done')
        rows = await pg.evaluate(f'{Q}.rows.map(r => [r.name.slice(0, 15), r.state, r.error || r.savedIn, r.used])'); [print('  ', r) for r in first[:2] + rows]
        U = {n: u for n, u, *_ in first[:2]}; U.update({r[0]: r[3] for r in rows})
        check('the broken file is reported and skipped', rows[0][1] == 'failed' and 'open' in rows[0][2]); check('the rest done, into the folder', all(r[1] == 'done' and r[2] == 'folder' for r in rows[1:]) and first[0][2] == 'folder' and not saved, saved)
        check('settings used: C', U[C]['level'] == 'max' and U[C]['even'] and U[C]['look']['adj'] == {'cas': .8}); check('settings used: D', U[D]['level'] == 'off' and not U[D]['even'] and U[D]['look']['adj'].get('exposure', 0) != 0, U[D]['look'])
        check('settings used: B, at normal speed', U[B_]['level'] == 'medium' and U[B_]['look']['adj'] == {'exposure': -.4} and U[B_]['speed'] == 1); check('A as edited by hand', U[A]['speed'] == .5 and U[A]['level'] == 'off')
        vids = {}
        for n, b in await pg.evaluate(MADE):
            open(f'{OUT}/{n}', 'wb').write(base64.b64decode(b)); vids[next(k for k in (A, B_, C, D) if k in n)] = frames(f'{OUT}/{n}')
        raw = {k: frames(f'{SRC}/{k}.mp4') for k in (A, B_, C, D)}; check('four videos', len(vids) == 4)
        for k in (B_, C): a, b = jitter(raw[k]), jitter(vids[k]); check(f'{k} steadier', b < .4 * a, f'{a:.2f} → {b:.2f} px')
        a, b = jitter(raw[D]), jitter(vids[D]); check('D left unsteadied', b > .8 * a, f'{a:.2f} → {b:.2f}')
        st = lambda v: abs(np.mean(v[:len(v) // 3]) - np.mean(v[-len(v) // 3:])); a, b = st(light(raw[C])), st(light(vids[C])); check('C: exposure step evened out', b < .3 * a, f'{a:.0f} → {b:.0f} levels')
        a, b = np.mean(light(raw[D])), np.mean(light(vids[D])); check('D: Auto light brightened it', b > a + 20, f'{a:.0f} → {b:.0f}'); a, b = np.mean(light(raw[B_])), np.mean(light(vids[B_])); check('B: exposure turned down', b < a - 15, f'{a:.0f} → {b:.0f}')
        check('C sharper than B', fine(vids[C]) > 1.1 * fine(vids[B_]), f'{fine(vids[C]):.3f} / {fine(vids[B_]):.3f}'); check('A: trim and half speed kept', abs(len(vids[A]) / 30 - 2) < .15 or abs(len(vids[A]) / 24 - 2) < .15, len(vids[A]))
        check('no longer "carry on"', await pg.evaluate(f'!{P}.queue.running')); await pg.click('#btnBatchClose'); await pg.wait_for_timeout(300); await shot('10_after')
        check('made ones marked and out of the queue', await tile(B_).locator('.made').inner_text() == '✓ made' and await cfg(B_) is None and await cfg(BAD) is not None)
        # picked one by one, taken back by the phone; then Stop
        pick = tempfile.mkdtemp(); fs = [shutil.copy(f'{SRC}/{k}.mp4', pick) for k in (B_, C)]
        await pg.set_input_files('#fileInput', fs); await pg.wait_for_function(f'{P}.items.length === 2 && !{Q}.securing', timeout=60000); shutil.rmtree(pick)
        await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300); check('no folder: says Downloads', 'Downloads' in await pg.inner_text('#batchBefore') and not await pg.is_visible('#batchFolderRow'))
        await pg.click('#btnBatchGo'); await pg.wait_for_function(f'{Q}.rows[1].state === "measuring" || {Q}.rows[1].state === "rendering"', timeout=300000); await pg.click('#btnBatchClose'); await pg.wait_for_function(f'!{Q}.running', timeout=60000); await pg.wait_for_timeout(500)
        st2 = await pg.evaluate(f'{Q}.rows.map(r => r.state)'); check('picked clips: first saved to Downloads, second stopped', st2 == ['done', 'skipped'] and len(saved) == 1, f'{st2} {saved}')
        await pg.click('#btnBatchClose'); await pg.click('#btnClipsClose'); await pg.set_input_files('#fileInput', f'{SRC}/{A}.mp4'); await pg.wait_for_function(f'{S}.clip && {S}.clip.name.startsWith("{A}")'); check('one clip still opens the editor', not await pg.is_visible('#clipsPage'))
        check('no page errors', not errs, errs[:3]); await br.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
