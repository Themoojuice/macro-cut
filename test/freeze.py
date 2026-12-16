"""Freeze frames: hold one frame for a few seconds in the export. Covers the Speed tab panel, the ❄ timeline marks,
undo/redo, trimmed-away freezes, the preview pausing on the frame, the export (length, the held frames identical,
silent while held) and save / start over. Usage: freeze.py clip.mp4  (a short clip with sound, e.g. clipC)"""
import asyncio, os, subprocess, sys, tempfile
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
S = 'window.__macrocut.state'
URL = 'http://localhost:8765/app/index.html'
OUT = tempfile.mkdtemp(prefix='freeze_')

def probe(f, what):
    return subprocess.run(['ffprobe', '-v', 'error', '-select_streams', what, '-show_entries', 'stream=codec_name,nb_frames,duration', '-of', 'csv=p=0', f],
                          capture_output=True, text=True).stdout.strip()

def frame_diffs(f):   # mean change between consecutive frames (grey, 160x90). H.264 never decodes a held frame
    # bit-identical (it keeps refining it, and restarts at each keyframe), so "held" means "barely changes".
    import numpy as np
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', f, '-vf', 'scale=160:90,format=gray', '-f', 'rawvideo', '-'], capture_output=True).stdout
    a = np.frombuffer(raw, np.uint8).reshape(-1, 90, 160).astype(np.float32)
    return list(np.abs(np.diff(a, axis=0)).mean(axis=(1, 2)))

def rms_db(f, a, b):
    r = subprocess.run(['ffmpeg', '-v', 'info', '-ss', str(a), '-t', str(b - a), '-i', f, '-map', '0:a', '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-'],
                       capture_output=True, text=True).stderr
    vals = [l.split(':')[-1].strip() for l in r.splitlines() if 'RMS level dB' in l]
    v = vals[-1] if vals else 'none'
    return -200.0 if v in ('-inf', 'none') else float(v)

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f': {extra}' if extra else ''))
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []; downloads = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.on('console', lambda m: print('  [page]', m.text[:140]) if 'reviving preview' in m.text else None)
        pg.on('download', lambda d: downloads.append(d))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        async def open_clip():
            await pg.set_input_files('#fileInput', CLIP)
            await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
            await pg.wait_for_timeout(1000)
        await open_clip()
        await pg.click('.dock-item[data-tab="tab-speed"]')
        T = await pg.evaluate(f'Array.from({S}.clip.times)')
        fps = await pg.evaluate(f'{S}.clip.fps'); D = await pg.evaluate(f'{S}.clip.duration')
        k = min(range(len(T)), key=lambda i: abs(T[i] - 1.0)); tf = T[k]
        print(f'clip {D:.2f} s at {fps:.1f} fps; freezing frame {k} at {tf:.4f} s')
        check('panel says how to use it', 'Freeze' in await pg.inner_text('#freezeInfo'))

        # ── add a freeze on the frame under the playhead ──
        await pg.evaluate(f'window.__macrocut.seek({tf + 0.004})'); await pg.wait_for_timeout(300)
        await pg.click('#btnFreeze'); await pg.wait_for_timeout(700)
        fz = await pg.evaluate(f'{S}.freezes')
        check('tap Freeze: one freeze on that frame, 1 s', len(fz) == 1 and abs(fz[0]['t'] - tf) < 1e-6 and fz[0]['secs'] == 1, str(fz))
        check('button turns into Remove', 'Remove' in await pg.inner_text('#btnFreeze'))
        check('one ❄ mark on the timeline', await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 1)
        await pg.click('#freezeLens .pill-btn[data-secs="2"]'); await pg.wait_for_timeout(700)
        check('2 s pill sets the length', await pg.evaluate(f'{S}.freezes[0].secs') == 2)
        info = await pg.inner_text('#freezeInfo')
        check('panel counts it', '1 freeze' in info and '2 s' in info, info)
        await pg.evaluate('(() => { const i = document.getElementById("freezeSecs"); i.value = 2.5; i.dispatchEvent(new Event("input", { bubbles: true })); })()')
        await pg.wait_for_timeout(700)
        check('slider sets the length', await pg.evaluate(f'{S}.freezes[0].secs') == 2.5)

        # ── undo / redo ──
        await pg.click('#btnUndo'); await pg.wait_for_timeout(300)
        check('undo: back to 2 s', await pg.evaluate(f'{S}.freezes.length && {S}.freezes[0].secs') == 2)
        await pg.click('#btnUndo'); await pg.click('#btnUndo'); await pg.wait_for_timeout(300)
        check('undo again: no freeze', await pg.evaluate(f'{S}.freezes.length') == 0)
        check('…and no ❄ mark', await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 0)
        for _ in range(2): await pg.click('#btnRedo')
        await pg.wait_for_timeout(300)
        check('redo brings it back at 2 s', await pg.evaluate(f'{S}.freezes.length && {S}.freezes[0].secs') == 2)

        # ── the panel follows the playhead ──
        await pg.evaluate(f'window.__macrocut.seek({T[k + 10] + 0.004})'); await pg.wait_for_timeout(400)
        check('off the freeze: button offers Freeze again', 'Freeze this frame' in await pg.inner_text('#btnFreeze'))
        await pg.click('#freezeList .pill-btn'); await pg.wait_for_timeout(400)
        mt = await pg.evaluate(f'{S}.mediaTime')
        check('tapping it in the list goes to it', 'Remove' in await pg.inner_text('#btnFreeze') and abs(mt - tf) < 0.5 / fps, f'{mt:.4f}')

        # ── trimmed away: does nothing, comes back with the part ──
        await pg.evaluate(f'window.__macrocut.seek({T[k + 6] + 0.004})'); await pg.wait_for_timeout(300)
        await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.click('#btnStartHere'); await pg.wait_for_timeout(700)
        check('cut away: no ❄ mark, not listed', await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 0
              and await pg.evaluate('document.getElementById("freezeList").style.display') == 'none')
        await pg.click('#btnExport'); await pg.wait_for_timeout(200)
        summ = await pg.inner_text('#exportSummary')
        check('cut away: export leaves it out', 'freeze' not in summ, summ)
        await pg.click('#btnExportCancel')
        await pg.click('#btnUndo'); await pg.wait_for_timeout(400)
        check('undo the cut: the freeze is back', await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 1)
        await pg.click('.dock-item[data-tab="tab-speed"]')

        # ── preview: playing across it stops on the frame for its length ──
        await pg.evaluate(f'window.__macrocut.seek({max(0, tf - 0.5)})')
        await pg.wait_for_function(f'!window.__macrocut.video.seeking && window.__macrocut.video.readyState >= 2 && Math.abs(window.__macrocut.video.currentTime - {max(0, tf - 0.5)}) < 0.01', timeout=15000)
        await pg.wait_for_timeout(300)
        ct = await pg.evaluate('window.__macrocut.video.currentTime')
        check('playhead sits at 0.5 s before Play', abs(ct - max(0, tf - 0.5)) < 0.01, f'{ct:.4f}')
        seen = await pg.evaluate(f'''() => new Promise(res => {{
          const v = window.__macrocut.video, s = window.__macrocut.state;
          document.getElementById('btnPlay').click();   // tap Play here, so the clock starts with playback
          const t0 = performance.now(); let a = null, z = null, at = null;
          const tick = () => {{
            const now = performance.now(), held = s.playing && v.paused;
            if (held && a === null) {{ a = now; at = v.currentTime; }}
            if (a !== null && !held && z === null && s.playing) z = now;
            if (z !== null && v.currentTime > {tf} + 0.1) return res({{ hold: (z - a) / 1000, at, after: v.currentTime, wait: (a - t0) / 1000 }});
            if (now - t0 > 9000) return res({{ hold: a === null ? -1 : (now - a) / 1000, at, after: v.currentTime, timeout: true }});
            requestAnimationFrame(tick);
          }};
          requestAnimationFrame(tick);
        }})''')
        print('  preview:', seen)
        check('preview stops on the frozen frame', seen['at'] is not None and tf - 1e-3 <= seen['at'] < tf + 0.9 / fps, str(seen))
        check('…for its length (2 s)', 1.7 <= seen['hold'] <= 2.6, f"{seen['hold']:.2f} s")
        check('…then plays on', not seen.get('timeout'), str(seen))
        check('…after playing up to it (not starting on it)', seen.get('wait', 0) > 0.4, f"reached it after {seen.get('wait', 0):.2f} s")
        await pg.click('#btnPlay'); await pg.wait_for_timeout(200)   # pause

        # ── export ──
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        await pg.click('#resGroup .pill-btn[data-res="720"]'); await pg.wait_for_timeout(200)
        summ = await pg.inner_text('#exportSummary'); print('  summary:', summ)
        check('summary: longer by the freeze, says so', summ.startswith(f'{D + 2:.1f} s') and '1 freeze' in summ, summ)
        check('summary: says the freeze is silent', 'freezes silent' in summ, summ)
        await pg.click('#btnExportGo')
        await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || document.getElementById("exportMsg").textContent.includes("failed")', timeout=900000)
        await pg.wait_for_timeout(600)
        msg = await pg.inner_text('#exportMsg'); print('  ', msg)
        check('export finished', 'Saved' in msg and downloads, msg)
        check('done message says the freeze is silent', 'freezes silent' in msg, msg)
        if downloads:
            out = os.path.join(OUT, 'freeze.mp4'); await downloads[-1].save_as(out)
            diffs = frame_diffs(out)
            still = [i for i, d in enumerate(diffs) if d < 0.8]   # consecutive frames that barely differ (held)
            runs = []
            for i in still:
                if runs and runs[-1][1] == i - 1: runs[-1][1] = i
                else: runs.append([i, i])
            want = round(2 * fps)   # the frame's own moment + 2 s: 2 s worth of repeats
            print(f'  {len(diffs) + 1} frames; still runs (frame from-to): {runs}')
            check('export: the right number of frames', abs(len(diffs) + 1 - round((D + 2) * fps)) <= 1, f'{len(diffs) + 1} vs {round((D + 2) * fps)}')
            check('export: the frame is held for 2 s', len(runs) == 1 and abs((runs[0][1] - runs[0][0] + 1) - want) <= 1, str(runs))
            check('export: the hold starts on the frozen frame', runs and abs(runs[0][0] - k) <= 1, str(runs))
            check('export: no frame doubled or dropped around it', len(runs) == 1, str(runs))
            a = probe(out, 'a'); print('  audio:', a)
            if a:
                quiet, loud = rms_db(out, tf + 0.3, tf + 1.7), rms_db(out, 0.05, max(0.3, tf - 0.1))
                src = rms_db(CLIP, 0.05, max(0.3, tf - 0.1))
                print(f'  sound RMS: before the freeze {loud:.1f} dB (source {src:.1f}), during it {quiet:.1f} dB')
                check('export: silent while the frame is held', quiet < -70 or quiet < src - 30, f'{quiet:.1f} dB')
                check('export: sound before the freeze kept', src < -70 or abs(loud - src) < 6, f'{loud:.1f} vs {src:.1f} dB')
            else:
                check('export: has a sound track', False, 'no audio stream')
        await pg.click('#btnExportCancel')

        # ── saved with the clip; Start over clears it ──
        await pg.wait_for_timeout(1500)
        await pg.goto('about:blank'); await pg.goto(URL); await pg.wait_for_timeout(800)
        await open_clip()
        fz = await pg.evaluate(f'{S}.freezes')
        check('saved with the clip: back after reopening', len(fz) == 1 and abs(fz[0]['t'] - tf) < 1e-6 and fz[0]['secs'] == 2, str(fz))
        check('…with its ❄ mark', await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 1)
        pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
        await pg.evaluate('document.getElementById("btnStartOver").click()'); await pg.wait_for_timeout(600)
        check('Start over clears freezes', await pg.evaluate(f'{S}.freezes.length') == 0
              and await pg.evaluate('document.querySelectorAll("#freezeMarks .freeze-mark").length') == 0)
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
asyncio.run(main())
