"""Sound with slowed parts. Clip: a tone that steps up 100 Hz every second (300 Hz in second 0, 400 Hz in second 1 ...),
so any stretch of exported sound says which second of the clip it came from.
 - parts 1-5 s (normal), 5-7 s at 0.5× (plays 4 s), 9-12 s (normal): the export has sound; 0-4 s and 8-11 s carry the
   clip's seconds 1-5 and 9-12 in place, 4-8 s are silent, and the sound is as long as the video
 - the same with Clean up sound on: cleaned sound, same layout
 - every part slowed: no sound track, no error
 - everything at normal speed, no clean-up: the clip's own sound passed through untouched (same as before)
usage: slow_sound.py tones.mp4 OUT [app_url]"""
import asyncio, os, sys, json, subprocess
import numpy as np
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, OUT = sys.argv[1], sys.argv[2]
URL = sys.argv[3] if len(sys.argv) > 3 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'
SR = 48000

def probe(path):
    return json.loads(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,duration', '-of', 'json', path], capture_output=True, text=True).stdout)['streams']

def audio(path):
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-f', 'f32le', '-ar', str(SR), '-'], capture_output=True)
    return np.frombuffer(p.stdout, np.float32)

def pitch(x):   # dominant frequency of a stretch
    w = x * np.hanning(len(x)); F = np.abs(np.fft.rfft(w)); return np.argmax(F[20:]) * SR / len(x) + 20 * SR / len(x)

async def export(pg, name):
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)
    summary = await pg.inner_text('#exportSummary'); audio_box = await pg.is_enabled('#expAudio')
    await pg.click('#btnExportGo')
    await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=500)
    msg = await pg.inner_text('#exportMsg')
    path = None
    if await pg.is_visible('#btnSave'):
        async with pg.expect_download() as dl: await pg.click('#btnSave')
        path = f'{OUT}_{name}.mp4'; await (await dl.value).save_as(path)
    await pg.click('#btnExportCancel'); await pg.wait_for_timeout(400)
    return path, msg, summary, audio_box

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    src = audio(CLIP)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        mixed = '[{start: 1, end: 5}, {start: 5, end: 7, speed: 0.5}, {start: 9, end: 12}]'

        def layout(path, label):
            st = probe(path); a = [s for s in st if s['codec_type'] == 'audio']; v = [s for s in st if s['codec_type'] == 'video'][0]
            check(f'{label}: has a sound track', bool(a), json.dumps(st))
            if not a: return
            y = audio(path)
            check(f'{label}: sound as long as the video', abs(len(y) / SR - float(v['duration'])) < 0.1, f'sound {len(y) / SR:.2f} s, video {float(v["duration"]):.2f} s')
            want = {0: 400, 1: 500, 2: 600, 3: 700, 8: 1200, 9: 1300, 10: 1400}   # output second → expected tone
            got = {k: pitch(y[int((k + 0.25) * SR):int((k + 0.75) * SR)]) for k in want}
            check(f'{label}: normal parts carry the right seconds of the clip, in place', all(abs(got[k] - want[k]) < 15 for k in want), ', '.join(f'{k}s:{got[k]:.0f}/{want[k]}' for k in want))
            rms = lambda s: float(np.sqrt(np.mean(s ** 2)) + 1e-12)
            quiet = 20 * np.log10(rms(y[int(4.1 * SR):int(7.9 * SR)]) / rms(y[int(0.1 * SR):int(3.9 * SR)]))
            check(f'{label}: slowed part (4-8 s) silent', quiet < -50, f'{quiet:.0f} dB vs the normal part')

        # 1. mixed speeds, original sound
        await pg.evaluate(f'{S}.segments = {mixed}; {S}.sel = 0')
        path, msg, summ, box = await export(pg, 'mixed')
        print('   summary:', summ, '| msg:', msg[:150])
        check('sound switch usable with a slowed part', box)
        check('summary says slowed parts are silent', 'slowed parts silent' in summ, summ)
        check('done message says so', 'slowed parts silent' in msg, msg[:200])
        if path: layout(path, 'mixed')
        # 2. mixed speeds, cleaned sound
        await pg.click('.dock-item[data-tab="tab-sound"]'); await pg.click('#tab-sound .big-switch')
        await pg.wait_for_function('window.__macrocut.sound().status === "ready" || window.__macrocut.sound().status === "error"', timeout=120000)
        path, msg, summ, box = await export(pg, 'mixed_clean')
        print('   summary:', summ, '| msg:', msg[:150])
        check('cleaned + slowed: done message', 'cleaned sound' in msg and 'slowed parts silent' in msg, msg[:200])
        if path: layout(path, 'mixed+clean')
        await pg.click('#tab-sound .big-switch'); await pg.wait_for_timeout(300)
        # 3. every part slowed: no sound
        await pg.evaluate(f'{S}.segments = [{{start: 1, end: 3, speed: 0.5}}]')
        path, msg, summ, box = await export(pg, 'allslow')
        check('every part slowed: export works', path is not None, msg[:120])
        if path: check('… with no sound track', not any(s['codec_type'] == 'audio' for s in probe(path)), json.dumps(probe(path)))
        # 4. all normal: passthrough as before
        await pg.evaluate(f'{S}.segments = [{{start: 2, end: 6}}]')
        path, msg, summ, box = await export(pg, 'normal')
        if path:
            st = probe(path); a = [s for s in st if s['codec_type'] == 'audio']
            check('normal speed: clip\'s own AAC sound kept', bool(a) and a[0]['codec_name'] == 'aac', json.dumps(a))
            y = audio(path)
            k = 2 * SR + 1024   # source 2 s onwards vs export start: find the offset, then compare
            seg = src[2 * SR:6 * SR]
            n = min(len(seg), len(y)) - 4096
            best = max(range(-2048, 2049, 1), key=lambda L: float(np.dot(seg[4096:4096 + n - 4096], y[4096 + L:4096 + L + n - 4096])) if 4096 + L >= 0 else -1e9)
            d = np.max(np.abs(seg[4096:n] - y[4096 + best:n + best]))
            check('… passed through untouched (same samples)', d < 1e-4, f'max difference {d:.2e} at offset {best}')
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
