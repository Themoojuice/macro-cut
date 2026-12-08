"""Sound clean-up in the real app, end to end.
A clip whose main mic has known bangs mixed in (and whose second mic only hears hiss) is opened; Clean up sound is
switched on; the status must report the mic choice and the bangs; the preview must play the cleaned sound in step
with the picture (video muted meanwhile); "that's the banging" mode must find the bangs from one pointed-at hit;
undo/redo and reopening the clip must bring the settings back; and an export with two parts must carry the cleaned
sound (matches the Node reference for those parts, bangs much quieter than in the original) at the right place.
usage: sound_e2e.py clip.mp4 bang_times.npy OUT [truth.m4a: the same sound without the bangs]"""
import asyncio, os, sys, json, subprocess
import numpy as np
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP, TIMES, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
TRUTH = sys.argv[4] if len(sys.argv) > 4 else None
URL = os.environ.get('APP_URL', 'http://localhost:8765/app/index.html')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 'window.__macrocut'
SR = 48000
SEGS = [(1.0, 9.0), (12.0, 20.0)]

def decode(path, ignore_edits=False):
    cmd = ['ffmpeg', '-v', 'error'] + (['-ignore_editlist', '1'] if ignore_edits else []) + ['-i', path, '-vn', '-f', 'f32le', '-ar', str(SR), '-']
    ch = int(json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=channels', '-of', 'json', path], capture_output=True, text=True).stdout)['streams'][0]['channels'])
    return np.frombuffer(subprocess.run(cmd, capture_output=True).stdout, np.float32).reshape(-1, ch)

def node_clean(x, opts):
    x.astype(np.float32).tofile('/tmp/e2e_in.f32')
    r = subprocess.run(['node', os.path.join(ROOT, 'test/sound.test.mjs'), '/tmp/e2e_in.f32', str(x.shape[1]), '/tmp/e2e_out.f32', json.dumps(opts)], capture_output=True, text=True)
    info = json.loads(r.stdout.strip().splitlines()[-1])
    return np.fromfile('/tmp/e2e_out.f32', np.float32).reshape(-1, info['outChannels']), info

def best_lag(a, b, max_lag):   # lag (samples) so that a[i] ≈ b[i + lag]
    n = min(len(a), len(b)) - 2 * max_lag
    seg = a[max_lag:max_lag + n]
    cs = [np.dot(seg, b[max_lag + L:max_lag + L + n]) for L in range(-max_lag, max_lag + 1)]
    return int(np.argmax(cs)) - max_lag

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    bang_t = np.load(TIMES)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' else None)
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.state.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.click('.dock-item[data-tab="tab-sound"]')
        check('Sound tab starts off', not await pg.is_checked('#soundOn') and (await pg.inner_text('#soundSub')) == 'Off')
        # ── switch on ──
        await pg.click('#tab-sound .big-switch')
        await pg.wait_for_function(f'{S}.sound().status === "ready" || {S}.sound().status === "error"', timeout=120000)
        sd = await pg.evaluate(f'{S}.sound()'); st = await pg.inner_text('#soundStatus')
        print('   status:', st.replace('\n', ' | '))
        check('clean-up finished', sd['status'] == 'ready', sd['status'])
        check('picks the main mic (second mic only hears hiss)', sd['info']['mic']['use'] == 'left' and 'left mic only' in st, json.dumps(sd['info']['mic']))
        found = sd['info']['bangs']['times']
        hits = sum(any(abs(t - f) < 0.06 for f in found) for t in bang_t)
        check('finds the bangs', hits >= 0.85 * len(bang_t) and len(found) - hits <= 0.2 * len(bang_t), f'{hits}/{len(bang_t)} found, {len(found) - hits} extra')
        check('voice brought to standard loudness', abs(sd['info']['level']['outLUFS'] + 16) < 1.0, str(sd['info']['level']))
        # ── preview plays the cleaned sound in step ──
        await pg.evaluate(f'{S}.seek(3.0)'); await pg.wait_for_timeout(300)
        await pg.click('#btnPlay'); await pg.wait_for_timeout(2500)
        sd = await pg.evaluate(f'{S}.sound()')
        check('preview plays cleaned sound, video muted', sd['playing'] and sd['videoMuted'] and sd['ctx'] == 'running', json.dumps({k: sd[k] for k in ('playing', 'videoMuted', 'ctx')}))
        offs = []
        for _ in range(8):
            sd = await pg.evaluate(f'{S}.sound()'); offs.append(sd['heard'] - sd['vt']) if sd['heard'] is not None else None
            await pg.wait_for_timeout(150)
        check('cleaned sound in step with the picture (<80 ms)', len(offs) == 8 and max(abs(o) for o in offs) < 0.08, f'heard − picture: {", ".join(f"{o*1000:.0f}" for o in offs)} ms (output latency {sd["lat"]*1000:.0f} ms)')
        await pg.evaluate('document.getElementById("btnCompare").dispatchEvent(new PointerEvent("pointerdown", {bubbles: true}))'); await pg.wait_for_timeout(200)
        await pg.evaluate('window.dispatchEvent(new PointerEvent("pointerup"))'); await pg.wait_for_timeout(300)
        sd = await pg.evaluate(f'{S}.sound()')
        check('❖ plays the original sound instead', not sd['playing'] and not sd['videoMuted'], json.dumps({k: sd[k] for k in ('playing', 'videoMuted')}))
        await pg.evaluate('document.getElementById("btnCompare").dispatchEvent(new PointerEvent("pointerdown", {bubbles: true}))'); await pg.wait_for_timeout(100)
        await pg.evaluate('window.dispatchEvent(new PointerEvent("pointerup"))'); await pg.wait_for_timeout(300)
        await pg.click('#btnPlay'); await pg.wait_for_timeout(200)
        sd = await pg.evaluate(f'{S}.sound()')
        check('pausing stops the cleaned sound', not sd['playing'], str(sd['playing']))
        # ── that's the banging ──
        t5 = float(bang_t[5]) + 0.3
        await pg.evaluate(f'{S}.seek({t5})'); await pg.wait_for_timeout(400)
        await pg.click('#btnTeach')
        await pg.wait_for_function(f'{S}.sound().ready && {S}.sound().status === "ready"', timeout=120000)
        sd = await pg.evaluate(f'{S}.sound()'); st = await pg.inner_text('#soundStatus')
        tf = sd['info']['bangs'].get('teach') or {}
        found = sd['info']['bangs']['times']; hits = sum(any(abs(t - f) < 0.06 for f in found) for t in bang_t)
        check('pointing at one bang finds the others', tf.get('found', 0) >= 0.85 * len(bang_t) and hits >= 0.85 * len(bang_t) and 'Took out' in st, f'{hits}/{len(bang_t)}; {st.splitlines()[1] if len(st.splitlines()) > 1 else st}')
        check('teach pill shows the picked moment', await pg.is_visible('#bangsTeachPill') and 'active' in (await pg.get_attribute('#bangsTeachPill', 'class')))
        # ── undo / redo ──
        await pg.wait_for_timeout(700)
        await pg.click('#btnUndo'); await pg.wait_for_timeout(500)
        check('undo goes back to Find & remove', await pg.evaluate(f'{S}.state.sound.bangs') == 'auto')
        await pg.click('#btnRedo'); await pg.wait_for_timeout(500)
        check('redo brings the picked bang back', await pg.evaluate(f'{S}.state.sound.bangs') == 'teach')
        await pg.click('#bangsGroup .pill-btn[data-bangs="auto"]'); await pg.click('#hissGroup .pill-btn[data-hiss="high"]')
        await pg.wait_for_function(f'{S}.sound().ready && {S}.sound().status === "ready"', timeout=120000)
        # ── saved with the edit ──
        await pg.wait_for_timeout(1500)
        await pg.reload(); await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.state.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        sv = await pg.evaluate(f'{S}.state.sound')
        check('reopening the clip restores the sound settings', sv['on'] and sv['hiss'] == 'high' and sv['bangs'] == 'auto', json.dumps(sv))
        await pg.wait_for_function(f'{S}.sound().ready && {S}.sound().status === "ready"', timeout=120000)
        # ── export two parts ──
        await pg.evaluate(f'{S}.state.segments = {json.dumps([{"start": a, "end": e} for a, e in SEGS])}')
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        summ = await pg.inner_text('#exportSummary')
        check('export summary mentions clean sound', 'clean sound' in summ, summ)
        await pg.click('#btnExportGo')
        await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|lost|stopped|Couldn/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=500)
        msg = await pg.inner_text('#exportMsg'); print('   export:', msg[:220])
        check('done message says the sound is cleaned', 'cleaned sound' in msg, msg[:160])
        async with pg.expect_download() as dl: await pg.click('#btnSave')
        out = OUT + '_sound.mp4'; await (await dl.value).save_as(out)
        check('no page errors', not errs, '; '.join(errs[:3]))
        await b.close()
    # ── the exported sound ──
    pr = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels,duration', '-of', 'json', out], capture_output=True, text=True).stdout)['streams']
    a = [s for s in pr if s['codec_type'] == 'audio']; v = [s for s in pr if s['codec_type'] == 'video']
    check('export has a sound track', bool(a), json.dumps(pr))
    if not a: return fails
    print('   audio stream:', a[0])
    y = decode(out)[:, 0]
    src = decode(CLIP, ignore_edits=True)                 # placed like the app places it (sample times, no edit list)
    ref, info = node_clean(src, {"voice": True, "hiss": "high", "bangs": "auto"})
    ref = ref[:, 0]
    want = np.concatenate([ref[int(s * SR):int(e * SR)] for s, e in SEGS])
    orig = np.concatenate([src[int(s * SR):int(e * SR), 0] for s, e in SEGS])
    lag = best_lag(want, y, 4800)
    n = min(len(want), len(y) - max(lag, 0)) - 4800
    yy = y[max(lag, 0):max(lag, 0) + n] if lag >= 0 else np.concatenate([np.zeros(-lag), y])[:n]
    ww = want[:n]
    g = np.dot(yy, ww) / np.dot(ww, ww)
    snr = 10 * np.log10(np.dot(ww, ww) / np.dot(yy - ww, yy - ww))
    check('exported sound is the cleaned sound (vs Node reference)', snr > 10 and abs(20 * np.log10(g)) < 1.5, f'SNR {snr:.1f} dB, gain {20*np.log10(g):+.2f} dB, offset {lag / SR * 1000:.1f} ms')
    check('exported sound lines up with the picture (<45 ms; AAC/Opus start-up delay)', abs(lag) / SR < 0.045, f'{lag / SR * 1000:.1f} ms')
    # bangs: energy in the 150 ms after each hit. With the bang-free truth: how much of the bang energy is gone
    # (the voice leveller turns loud moments down by itself, so raw levels understate it; match levels away from hits)
    hit_idx, off = [], 0.0
    for s, e_ in SEGS:
        hit_idx += [int((off + t - s) * SR) for t in bang_t if s + 0.02 < t < e_ - 0.2]; off += e_ - s
    def at_hits(x): return 10 * np.log10(np.mean([np.mean(x[i:i + int(0.15 * SR)] ** 2) for i in hit_idx]))
    away = np.ones(n, bool)
    for i in hit_idx: away[i:i + int(0.5 * SR)] = False
    nob, _ = node_clean(src, {"voice": True, "hiss": "high", "bangs": "off"})
    nob = np.concatenate([nob[int(s * SR):int(e * SR), 0] for s, e in SEGS])[:n]
    if TRUTH:
        tsrc = decode(TRUTH, ignore_edits=True)
        tru, _ = node_clean(tsrc[:len(src)], {"voice": True, "hiss": "high", "bangs": "off"})
        tru = np.concatenate([tru[int(s * SR):int(e * SR), 0] for s, e in SEGS])[:n]
        k = lambda x: np.sqrt(np.mean(tru[away] ** 2) / np.mean(x[away] ** 2))
        Eo, Ea, Et = at_hits(nob * k(nob)), at_hits(yy * k(yy)), at_hits(tru)
        gone = 1 - (10 ** (Ea / 10) - 10 ** (Et / 10)) / (10 ** (Eo / 10) - 10 ** (Et / 10))
        check('bang energy removed in the export (vs the bang-free truth)', gone > 0.7, f'{100 * gone:.0f}% gone: after each hit {Ea:.1f} dB vs {Et:.1f} dB with no bangs at all, {Eo:.1f} dB without removal')
    else:
        drop = at_hits(nob) - at_hits(yy)
        check('bangs quieter in the export (vs same clean-up without bang removal)', drop > 1, f'{drop:.1f} dB')
    dv = float(v[0]['duration']); da = float(a[0]['duration'])
    check('sound as long as the video', abs(dv - da) < 0.15, f'video {dv:.2f} s, sound {da:.2f} s')
    return fails

fails = asyncio.run(main())
print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
sys.exit(1 if fails else 0)
