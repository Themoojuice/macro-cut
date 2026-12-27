"""Slow-motion replay: a moment plays normally, then again in slow motion, then the clip carries on. Covers the Speed tab
panel, the ↺ timeline marks, undo/redo, trimmed-away moments, the preview (goes back, plays slowly and silently, carries
on or stops), the export (the clip's own frames untouched, the replay slow, silent there) and save / start over.
Usage: replay.py clip.mp4 outdir [moment in seconds]   (a clip with sound, 2-10 s; by default the moment is 1.2 s in)"""
import asyncio, os, subprocess, sys
import numpy as np
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]; OUT = sys.argv[2]; AT = float(sys.argv[3]) if len(sys.argv) > 3 else 1.2
S = 'window.__macrocut.state'
URL = 'http://localhost:8765/app/index.html'
os.makedirs(OUT, exist_ok=True)

def grey(f, w=90, h=90):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', f, '-vf', f'scale={w}:{h},format=gray', '-f', 'rawvideo', '-'], capture_output=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, h, w).astype(np.float32)
def rms_db(f, a, b):
    r = subprocess.run(['ffmpeg', '-v', 'info', '-ss', str(a), '-t', str(b - a), '-i', f, '-map', '0:a', '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-'], capture_output=True, text=True).stderr
    v = ([l.split(':')[-1].strip() for l in r.splitlines() if 'RMS level dB' in l] or ['none'])[-1]
    return -200.0 if v in ('-inf', 'none') else float(v)

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f': {extra}' if extra else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True, service_workers='block')
        pg = await ctx.new_page(); errs = []; downloads = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.on('download', lambda d: downloads.append(d))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        async def open_clip():
            await pg.set_input_files('#fileInput', CLIP)
            await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
            await pg.wait_for_timeout(1000)
        marks = lambda: pg.evaluate('document.querySelectorAll("#replayMarks .replay-mark").length')
        async def seek(t):
            await pg.evaluate(f'window.__macrocut.seek({t})')
            await pg.wait_for_function(f'!window.__macrocut.video.seeking && window.__macrocut.video.readyState >= 2 && Math.abs(window.__macrocut.video.currentTime - {t}) < 0.01', timeout=15000)
            await pg.wait_for_timeout(250)
        await open_clip()
        await pg.click('.dock-item[data-tab="tab-speed"]')
        T = await pg.evaluate(f'Array.from({S}.clip.times)'); fps = await pg.evaluate(f'{S}.clip.fps'); D = await pg.evaluate(f'{S}.clip.duration')
        k = min(range(len(T)), key=lambda i: abs(T[i] - AT)); tm = T[k]
        print(f'clip {D:.2f} s at {fps:.1f} fps; the moment is frame {k} at {tm:.4f} s')

        # ── panel, undo, marks ──
        check('panel says how to use it', 'Replay' in await pg.inner_text('#replayInfo'))
        await seek(tm + 0.004)
        await pg.click('#btnReplay'); await pg.wait_for_timeout(700)
        r = await pg.evaluate(f'{S}.replays')
        check('tap Replay: one replay on that frame, ¼×, slowing right down', len(r) == 1 and abs(r[0]['t'] - tm) < 1e-6 and r[0]['speed'] == 0.25 and r[0]['deep'] is True, str(r))
        check('button turns into Remove, one ↺ mark', 'Remove' in await pg.inner_text('#btnReplay') and await marks() == 1)
        print('  ', await pg.inner_text('#replayFrames'), '|', await pg.inner_text('#replayInfo'))
        await pg.screenshot(path=os.path.join(OUT, 'panel.png'))
        await pg.click('#replaySpeeds .pill-btn[data-speed="0.5"]'); await pg.wait_for_timeout(700)
        await pg.click('#replayDeep'); await pg.wait_for_timeout(700)
        r = await pg.evaluate(f'{S}.replays[0]')
        check('speed and slowing down can be changed', r['speed'] == 0.5 and r['deep'] is False, str(r))
        for want in ('True', '0.25', 'none'):
            await pg.click('#btnUndo'); await pg.wait_for_timeout(300)
            r = await pg.evaluate(f'{S}.replays[0] || null')
            check(f'undo → {want}', (r is None) if want == 'none' else (r['deep'] is True if want == 'True' else r['speed'] == 0.25), str(r))
        check('…and no ↺ mark', await marks() == 0)
        await pg.click('#btnRedo'); await pg.wait_for_timeout(300)
        check('redo brings it back', await marks() == 1)

        # ── cut away: does nothing, comes back with the part ──
        await seek(T[k + 4] + 0.004)
        check('off the moment: button offers Replay again', 'Replay this moment' in await pg.inner_text('#btnReplay'))
        await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.click('#btnStartHere'); await pg.wait_for_timeout(700)
        await pg.click('#btnExport'); await pg.wait_for_timeout(200)
        summ = await pg.inner_text('#exportSummary')
        check('cut away: no mark, export leaves it out', await marks() == 0 and 'replay' not in summ, summ)
        await pg.click('#btnExportCancel'); await pg.click('#btnUndo'); await pg.wait_for_timeout(400)
        check('undo the cut: it\'s back', await marks() == 1)
        await pg.click('.dock-item[data-tab="tab-speed"]')

        # ── preview ──
        t0 = max(0, tm - 0.4); await seek(t0)
        log = await pg.evaluate(f'''() => new Promise(res => {{
          const v = window.__macrocut.video, s = window.__macrocut.state, log = []; let last = '';
          document.getElementById('btnPlay').click(); const t0 = performance.now(); let was = false;
          const tick = () => {{
            const now = performance.now(); log.push([Math.round(now - t0), +v.currentTime.toFixed(3), !!s.replaying, v.playbackRate, v.muted, v.paused]);
            if (s.replaying) was = true;
            if ((was && !s.replaying && now - (tick.over = tick.over || now) > 500) || now - t0 > 25000 || (!s.playing && now - t0 > 600)) return res(log);
            requestAnimationFrame(tick);
          }}; requestAnimationFrame(tick);
        }})''')
        rp = [x for x in log if x[2] and not x[5]]; before = [x for x in log if not x[2] and (not rp or x[0] < rp[0][0])]; after = [x for x in log if not x[2] and rp and x[0] > rp[-1][0]]
        check('preview: normal speed first, past the moment', before and max(x[1] for x in before) > tm + 0.1 and all(x[3] == 1 for x in before), f'to {max(x[1] for x in before):.2f} s' if before else '')
        check('preview: then goes back', bool(rp) and rp[0][1] < tm - 0.2, str(rp[:1]))
        if rp:
            check('preview: slow, slowest at the moment, silent', min(x[3] for x in rp) < 0.1 and max(x[3] for x in rp) <= 0.2501 and all(x[4] for x in rp[1:]), f'{min(x[3] for x in rp):.3f}–{max(x[3] for x in rp):.3f}×')
            check('preview: shows it to a little after the moment', rp[-1][1] >= min(tm + 0.15, D - 0.1), f'{rp[-1][1]:.2f} s; took {(rp[-1][0] - rp[0][0]) / 1000:.1f} s')
            check('preview: only once, then carries on (or stops at the end)', after and (after[-1][1] > tm + 0.3 or not await pg.evaluate(f'{S}.playing')) and after[-1][3] == 1, str(after[-1:]))
            check('preview: sound back on afterwards', not await pg.evaluate('window.__macrocut.video.muted'))
        if await pg.evaluate(f'{S}.playing'): await pg.click('#btnPlay')
        await pg.wait_for_timeout(200)

        # ── export, against the same export without the replay ──
        async def export(name):
            n = len(downloads)
            await pg.click('#btnExport'); await pg.wait_for_timeout(300)
            if await pg.evaluate('!!document.querySelector(\'#resGroup .pill-btn[data-res="720"]\')'): await pg.click('#resGroup .pill-btn[data-res="720"]')
            await pg.wait_for_timeout(200)
            summ = await pg.inner_text('#exportSummary'); print('  summary:', summ, flush=True)
            await pg.click('#btnExportGo')
            await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || document.getElementById("exportMsg").textContent.includes("failed")', timeout=900000)
            await pg.wait_for_timeout(600); msg = await pg.inner_text('#exportMsg'); print('  ', msg[:260], flush=True)
            await pg.click('#btnExportCancel')
            if len(downloads) == n: return None, summ, msg
            f = os.path.join(OUT, name); await downloads[-1].save_as(f); return f, summ, msg
        f1, s1, m1 = await export('replay.mp4')
        check('export with the replay finished', bool(f1), m1)
        check('summary and message say so', '1 slow-motion replay' in s1 and 'replays silent' in s1, s1)
        await pg.wait_for_timeout(1300)
        await pg.click('#replayList .pill-btn'); await pg.wait_for_timeout(400); await pg.click('#btnReplay'); await pg.wait_for_timeout(500)
        f0, s0, m0 = await export('plain.mp4')
        await pg.click('#btnUndo'); await pg.wait_for_timeout(1500)
        if f0 and f1:
            A, B = grey(f0), grey(f1); said = float(s1.split(' s')[0])
            check('as long as it said', abs(len(B) / fps - said) < 0.15, f'{len(B) / fps:.2f} vs {said} s')
            stop = min(len(A), int(round((tm + 0.85) * fps)) - 10)   # before the dissolve
            d = np.abs(A[:stop] - B[:stop]).mean((1, 2))
            check('the clip itself is untouched up to the replay', d.max() < 2.0, f'worst {d.max():.2f} of 255 over {stop} frames')
            # which of the clip's frames each replay frame looks most like
            m = [int(np.abs(A - x).mean((1, 2)).argmin()) for x in B]; back = [i for i in range(stop, len(m)) if m[i] < k - 5]
            check('then it goes back and plays the moment again', bool(back), f'from output frame {back[0] if back else None}, clip frame {m[back[0]] if back else None}')
            if back:
                seg = m[back[0]:back[0] + int(5.5 * fps)]; near = sum(1 for x in seg if abs(x - k) <= 1)
                check('slowest at the moment', near >= 0.6 * fps, f'{near} output frames within one frame of it')
            if len(T) - k > 1.2 * fps:
                tail = np.abs(A[-8:] - B[-8:]).mean((1, 2)); check('and the clip carries on to its own end', tail.max() < 3, f'{tail.max():.2f}')
            q = back[0] / fps + 1.0 if back else 0
            if rms_db(CLIP, 0.05, 1) > -70:
                print(f'  sound: clip {rms_db(CLIP, 0.05, 1):.1f}, video start {rms_db(f1, 0.05, 1):.1f}, during the replay {rms_db(f1, q, q + 1.5):.1f} dB')
                check('silent during the replay, sound before it kept', rms_db(f1, q, q + 1.5) < -75 and abs(rms_db(f1, 0.05, 1) - rms_db(CLIP, 0.05, 1)) < 6)

        # ── saved with the clip; Start over clears it ──
        await pg.goto('about:blank'); await pg.goto(URL); await pg.wait_for_timeout(800); await open_clip()
        r = await pg.evaluate(f'{S}.replays')
        check('saved with the clip: back after reopening, with its mark', len(r) == 1 and abs(r[0]['t'] - tm) < 1e-6 and await marks() == 1, str(r))
        pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
        await pg.evaluate('document.getElementById("btnStartOver").click()'); await pg.wait_for_timeout(600)
        check('Start over clears it', await pg.evaluate(f'{S}.replays.length') == 0 and await marks() == 0)
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
