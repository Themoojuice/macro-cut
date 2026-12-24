"""Clips of one spider joined into one video: order, one shape, matched light and colour (checked on the finished video),
sound in step, and the clips' own saved edits left alone.
Usage: join.py outdir clip1.mp4 clip2.mp4 …      (serve the repo at http://localhost:8765/app first; clips of the same subject)
Env: PLANT="n:stops,n:stops" darkens or brightens clip n (from 1) first; CROP=1 fills the frame; NOMATCH=1 leaves the light alone; REAL=1: steadied, Auto light, clip 2 trimmed and edited by hand."""
import asyncio, json, os, subprocess, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
OUT, CLIPS = sys.argv[1], sys.argv[2:]; os.makedirs(OUT, exist_ok=True); fails = []; REAL = bool(os.environ.get('REAL'))
S, Q, P = 'window.__macrocut.state', 'window.__macrocutBatch.state', 'window.__macrocutBatch.page'
def check(n, ok, x=''):
    print(('PASS ' if ok else 'FAIL ') + n + (f'  {x}' if x != '' else ''), flush=True)
    if not ok: fails.append(n)
probe = lambda f, e, *a: json.loads(subprocess.check_output(['ffprobe', '-v', 'error', *a, '-show_entries', e, '-of', 'json', f]))
for p in filter(None, os.environ.get('PLANT', '').split(',')):
    k, g = p.split(':'); k = int(k) - 1; f = f'{OUT}/planted_{os.path.basename(CLIPS[k])}'; g = 2 ** (float(g) / 2.2)
    subprocess.check_call(['ffmpeg', '-v', 'error', '-y', '-i', CLIPS[k], '-vf', f"scale=out_range=tv,format=gbrp,lutrgb=r='clip(val*{g},0,255)':g='clip(val*{g},0,255)':b='clip(val*{g},0,255)',scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-g', '30', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'copy', f]); CLIPS[k] = f
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']); c = await b.new_context(viewport={'width': 412, 'height': 915}, device_scale_factor=2, has_touch=True, accept_downloads=True); pg = await c.new_page(); errs = []; got = []
        pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('download', lambda d: got.append(d)); pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' and 'favicon' not in m.text else None)
        edit_of = lambda n: pg.evaluate("n => (async () => { const s = await import('./js/store.js'), f = document.getElementById('fileInput').files[n]; const p = await s.loadProject(s.clipKey(f)); return p && [p.segments, p.look, p.stab.on]; })()", n)
        await pg.goto('http://localhost:8765/app/index.html'); await pg.wait_for_timeout(500)
        if REAL:   # clip 2 edited by hand first: trimmed, brighter
            await pg.set_input_files('#fileInput', CLIPS[1]); await pg.wait_for_function(f'{S}.clip && {S}.previewInfo', timeout=60000); await pg.wait_for_timeout(800)
            await pg.evaluate(f"(async () => {{ {S}.segments = [{{ start: 0.2, end: 2.7 }}]; {S}.look = {{ preset: 'pop', off: false, adj: {{ exposure: 0.2 }} }}; (await import('./js/app/base.js')).persist(); }})()"); await pg.wait_for_timeout(1300); mine = await edit_of(0)
        await pg.set_input_files('#fileInput', CLIPS); await pg.wait_for_function(f'{P}.items.length === {len(CLIPS)} && !{Q}.securing && {P}.items.every(i => i.pic)', timeout=120000)
        if REAL: await pg.wait_for_timeout(500); check('the edited clip keeps its edit', await pg.evaluate(f'{P}.items[1].cfg.asIs')); await pg.click('#btnClipAuto')
        for n in range(0 if REAL else len(CLIPS)):
            await pg.locator('.clip-tile').nth(n).click() if n else None
            await pg.locator('#clipLevel .pill-btn', has_text='Off').click(); await pg.locator('#clipLooks .pill-btn', has_text='As filmed').click()
        await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300); await pg.check('#batchJoin'); await pg.locator('#batchRes .pill-btn', has_text='720p').click()
        if os.environ.get('CROP'): await pg.click('#batchShape [data-crop="1"]')
        if os.environ.get('NOMATCH'): await pg.uncheck('#batchMatch')
        await pg.evaluate(f'{Q}.rows = {json.dumps([os.path.basename(x) for x in CLIPS])}.map(n => {Q}.rows.find(r => r.name === n))'); await pg.click('[data-down="0"]'); await pg.click('[data-up="1"]')
        check('order can be changed and put back', await pg.evaluate(f'{Q}.rows.map(r => r.name)') == [os.path.basename(x) for x in CLIPS]); await pg.screenshot(path=f'{OUT}/1_ready.png')
        await pg.click('#btnBatchGo'); await pg.wait_for_function(f'{Q}.running'); await pg.wait_for_function(f'{Q}.phase === "Making" && {Q}.rows.some(r => r.state === "rendering")', timeout=600000); await pg.screenshot(path=f'{OUT}/2_making.png')
        await pg.wait_for_function(f'!{Q}.running', timeout=2400000); await pg.wait_for_timeout(1500); await pg.screenshot(path=f'{OUT}/3_done.png')
        for r in await pg.evaluate(f'{Q}.rows.map(r => [r.name, r.state, r.said, r.shift, r.fit, r.error])'): print('  ', r)
        J = await pg.evaluate(f'{Q}.joined && {{ name: {Q}.joined.name, starts: {Q}.joined.starts, secs: {Q}.joined.secs, silent: {Q}.joined.silent }}'); check('joined', bool(J) and len(got) == 1, J)
        await got[0].save_as(f'{OUT}/joined.mp4'); f = f'{OUT}/joined.mp4'; json.dump(J, open(f'{OUT}/joined.json', 'w'))
        st = probe(f, 'stream=codec_type,width,height,nb_frames,duration,avg_frame_rate')['streams']; print('  ', st); D = [float(probe(x, 'format=duration')['format']['duration']) for x in CLIPS]
        check('as long as the clips together', abs(float(st[0]['duration']) - (sum(D) if not REAL else sum(D) - D[1] + 2.5)) < .15 * len(D)); check('sound as long as the picture', len(st) < 2 or abs(float(st[1]['duration']) - float(st[0]['duration'])) < .15)
        e = subprocess.run(['ffmpeg', '-v', 'warning', '-i', f, '-f', 'null', '-'], capture_output=True, text=True).stderr; check('plays from end to end without a complaint', not e.strip(), e[:300])
        check('plays in the app', await pg.evaluate("(async () => { const v = document.getElementById('joinedVideo'); v.muted = true; v.currentTime = v.duration * 0.7; await new Promise(r => v.addEventListener('seeked', r, { once: true })); return v.videoWidth > 0 && !v.error; })()"))
        if REAL: check('the hand-made edit is exactly as it was', await edit_of(1) == mine, mine)
        else:
          saved = await pg.evaluate("(async () => { const s = await import('./js/store.js'), o = []; for (const r of window.__macrocutBatch.state.rows) { const p = await s.loadProject(r.key); o.push([p.look.off, p.look.adj]); } return o; })()"); check('the match isn\'t saved into the clips\' own edits', all(x == [True, {}] for x in saved), saved)
        check('settings back to normal', await pg.evaluate(f'!{S}.fit && !{S}.noSave && {S}.exp.fps === "auto"'))
        # stopping partway leaves nothing behind
        await pg.click('#btnBatchClose'); await pg.evaluate("document.getElementById('fileInput').value = ''"); await pg.set_input_files('#fileInput', CLIPS[:2]); await pg.wait_for_function(f'{P}.items.length === 2 && !{Q}.securing', timeout=120000); await pg.click('#btnClipsNext'); await pg.wait_for_timeout(300)
        await pg.click('#btnBatchGo'); await pg.wait_for_function(f'{Q}.phase === "Making" && {Q}.rows[1].state === "rendering"', timeout=900000); await pg.mouse.click(200, 60); await pg.wait_for_timeout(200); await pg.click('#btnBatchClose')   # (a tap wakes the black screen)
        await pg.wait_for_function(f'!{Q}.running', timeout=120000)
        check('Stop: nothing saved, settings back', len(got) == 1 and await pg.evaluate(f'!{S}.fit && !{S}.noSave && !{Q}.joined && {S}.exp.fps === "auto"'), await pg.evaluate(f'{Q}.rows.map(r => r.state)'))
        check('no errors', not errs, errs[:3]); await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
