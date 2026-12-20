"""Best bits, end to end on a real clip: picks the good moments (sharp, not cut off by the frame on a black background),
joins them with dissolves, fades in and out, holds the last frame, and keeps the subject in one place so each dissolve
lands it on itself. Exports with and without soft joins and measures both.
Usage: bestbits_e2e.py clip.mp4 outdir [shots dir]
clip.mp4: a UV-fluorescence clip on a black background (H.264, e.g. 20261220_015329)."""
import asyncio, os, sys, json
import numpy as np, cv2
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OUTD = sys.argv[1], sys.argv[2]
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None
S = 'window.__macrocut.state'
os.makedirs(OUTD, exist_ok=True)

def measure(path):
    cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS); rows = []; prev = None
    while True:
        ok, f = cap.read()
        if not ok: break
        g = cv2.cvtColor(cv2.resize(f, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
        w = np.clip(g - 40, 0, None); s = w.sum(); ys, xs = np.mgrid[0:180, 0:320]
        cx, cy = ((w * xs).sum() / s, (w * ys).sum() / s) if s > 50 else (np.nan, np.nan)
        rows.append([g.mean(), cx / 320, cy / 180, np.abs(g - prev).mean() if prev is not None else 0.0]); prev = g
    return fps, np.array(rows)

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f'  {extra}' if extra else ''))
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(800)
        dur = await pg.evaluate(f'{S}.clip.duration')
        # 0.8× first (Best bits aims at the length on screen)
        await pg.evaluate('window.__macrocut.setSpeed(0.8)'); await pg.wait_for_timeout(600)
        await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.wait_for_timeout(300)
        check('Trim tab shows Best bits', await pg.is_visible('#btnBestBits') and await pg.is_visible('#bbLen'))
        check('about 30 s chosen by default', await pg.evaluate("document.querySelector('#bbLen .pill-btn.active').dataset.len") == '30')
        check('soft joins off to begin with', not await pg.is_checked('#softJoins'))
        await pg.click('#btnBestBits')
        await pg.wait_for_function(f'{S}.joins === true', timeout=3600000)
        await pg.wait_for_timeout(1500)
        r = await pg.evaluate(f'''(() => {{ const s = {S}; return {{ segs: s.segments.map(x => [x.start, x.end]), fz: s.freezes, joins: s.joins, stab: s.stab.on, crop: s.plan && s.plan.cropPct, frm: !!(s.analysis && s.analysis.frm) }}; }})()''')
        info = await pg.inner_text('#bbInfo'); print('   info:', info)
        segs = r['segs']; kept = sum(e - s for s, e in segs)
        print('   parts:', ' '.join(f'{s:.2f}–{e:.2f}' for s, e in segs))
        check('framing measured', r['frm'])
        check('several moments picked', 5 <= len(segs) <= 25, f'{len(segs)} parts')
        check('about 30 s on screen at 0.8× (≈ 24 s of clip)', 18 < kept < 27, f'{kept:.1f} s of clip')
        check('far less than the whole clip', kept < 0.45 * dur, f'{kept:.1f} of {dur:.1f} s')
        check('parts in clip order', all(segs[i][0] >= segs[i - 1][1] - 1e-6 for i in range(1, len(segs))))
        last = segs[-1]
        check('last frame held for a second', any(abs(f['secs'] - 1) < 1e-9 and last[0] <= f['t'] < last[1] and last[1] - f['t'] < 0.04 for f in r['fz']), json.dumps(r['fz']))
        check('soft joins on, switch shows it', r['joins'] and await pg.is_checked('#softJoins'))
        check('steadied on the black, no zoom-in', r['stab'] and abs(r['crop'] or 0) < 1e-6, f"crop {r['crop']}")
        check('summary text says what was kept and left out', 'Kept' in info and 'Left out' in info and 'cut off by the frame' in info)
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/1_bestbits.png')
        # one undo step puts the parts, freeze and joins back as they were; redo brings the cut back
        await pg.wait_for_timeout(1200)
        await pg.click('#btnUndo'); await pg.wait_for_timeout(900)
        u = await pg.evaluate(f'({{ n: {S}.segments.length, joins: {S}.joins, fz: {S}.freezes.length, sw: document.getElementById("softJoins").checked }})')
        check('undo: whole clip again, no joins, no freeze', u['n'] == 1 and not u['joins'] and u['fz'] == 0 and not u['sw'], json.dumps(u))
        await pg.click('#btnRedo'); await pg.wait_for_timeout(900)
        u = await pg.evaluate(f'({{ n: {S}.segments.length, joins: {S}.joins }})')
        check('redo: the cut is back', u['n'] == len(segs) and u['joins'], json.dumps(u))
        check('Look and Speed set for the whole cut', await pg.evaluate(f'{S}.scope') == 'all')
        await pg.evaluate(f"(() => {{ const b = document.querySelector('#lookPresets .pill-btn[data-preset=\"uv\"]'); b && b.click(); }})()")
        await pg.wait_for_timeout(1200)
        async def export(name):
            await pg.click('#btnExport'); await pg.wait_for_timeout(500)
            summ = await pg.inner_text('#exportSummary')
            if await pg.is_checked('#expAudio'): await pg.uncheck('#expAudio')
            async with pg.expect_download(timeout=3600000) as dl:
                await pg.click('#btnExportGo')
            d = await dl.value; out = os.path.join(OUTD, name); await d.save_as(out)
            await pg.wait_for_timeout(500)
            await pg.evaluate("document.getElementById('exportSheet').classList.remove('open')"); await pg.wait_for_timeout(500)
            return summ, out
        summ, soft = await export('soft.mp4'); print('   summary:', summ)
        check('export summary: soft joins with dissolves, 24 fps every frame once', 'soft joins (' in summ and 'dissolve' in summ and '24 fps (every frame once)' in summ)
        check('one look for the whole cut (UV glow on every part)', 'per-part looks' not in summ and await pg.evaluate(f'{S}.look.preset') == 'uv')
        want = float(summ.split(' s ·')[0])
        fps, m = measure(soft)
        n = len(m); secs = n / fps
        print(f'   soft: {n} frames, {secs:.2f} s at {fps:.0f} fps')
        check('length matches the summary', abs(secs - want) < 0.15, f'{secs:.2f} vs {want:.2f}')
        check('fades in from black', m[0, 0] < 0.25 * np.median(m[:, 0]), f'{m[0, 0]:.1f} vs median {np.median(m[:, 0]):.1f}')
        check('fades out to black', m[-1, 0] < 0.25 * np.median(m[:, 0]), f'{m[-1, 0]:.1f}')
        tail = m[-int(0.9 * fps):-int(0.65 * fps)]
        check('held frame before the fade (no change frame to frame)', np.all(tail[1:, 3] < 0.5), f'max change {tail[1:, 3].max():.2f}')
        core = m[int(0.4 * fps):-int(1.7 * fps)]
        sx, sy = np.nanstd(core[:, 1]), np.nanstd(core[:, 2])
        check('subject held in one place across the parts', sx < 0.04 and sy < 0.06, f'spread x {sx:.3f} y {sy:.3f} of the frame')
        # the same cut with hard joins, for comparison
        await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.uncheck('#softJoins'); await pg.wait_for_timeout(1200)
        summ2, hard = await export('hard.mp4'); print('   summary (hard):', summ2)
        check('summary without soft joins', 'soft joins' not in summ2)
        fps2, m2 = measure(hard)
        cuts = len(segs) - 1
        jumps_hard = np.sort(m2[1:, 3])[-cuts:]; jumps_soft = np.sort(m[1:, 3])[-cuts:]
        print(f'   biggest frame-to-frame changes: hard {np.median(jumps_hard):.2f}, soft {np.median(jumps_soft):.2f}')
        check('soft joins: no hard cuts (the biggest changes much smaller)', np.median(jumps_soft) < 0.6 * np.median(jumps_hard))
        check('hard version longer by the dissolves', len(m2) > len(m), f'{len(m2)} vs {len(m)} frames')
        # undo / reload
        await pg.click('#softJoins'); await pg.wait_for_timeout(1200)
        check('soft joins back on', await pg.evaluate(f'{S}.joins'))
        await pg.reload(); await pg.wait_for_timeout(800)
        await pg.set_input_files('#fileInput', CLIP); await pg.wait_for_function(f'{S}.clip', timeout=60000); await pg.wait_for_timeout(1500)
        back = await pg.evaluate(f'({{ joins: {S}.joins, n: {S}.segments.length, frm: !!({S}.analysis && {S}.analysis.frm), sw: document.getElementById("softJoins").checked }})')
        check('reopened: parts, soft joins and framing restored', back['joins'] and back['sw'] and back['n'] == len(segs) and back['frm'], json.dumps(back))
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
