"""Export details: the done message says where the time went in plain words and what bitrate came out; Copy details
copies one line with every number; the Speed test switches (frames to the encoder A/B, strict file size) take effect
and show in the details; the measured video bitrate matches the file.
usage: details.py clip.mp4 [app_url]"""
import asyncio, os, sys, json, subprocess, re
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:8765/app/index.html'
S = 'window.__macrocut.state'

async def export(pg, path):
    await pg.click('#btnExport'); await pg.wait_for_timeout(300)
    await pg.click('#btnExportGo')
    await pg.wait_for_function('document.getElementById("btnSave").style.display !== "none" || /failed|stopped/i.test(document.getElementById("exportMsg").textContent)', timeout=900000, polling=500)
    msg = await pg.inner_text('#exportMsg')
    copy_vis = await pg.is_visible('#btnCopyDetails')
    details = None
    if copy_vis:
        await pg.click('#btnCopyDetails'); await pg.wait_for_timeout(300)
        details = await pg.evaluate('navigator.clipboard.readText()')
    if await pg.is_visible('#btnSave'):
        async with pg.expect_download() as dl: await pg.click('#btnSave')
        await (await dl.value).save_as(path)
    await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
    return msg, details

def vbitrate(path):
    j = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=bit_rate,nb_frames,duration', '-of', 'json', path], capture_output=True, text=True).stdout)['streams'][0]
    return int(j['bit_rate']), int(j['nb_frames'])

async def main():
    fails = []
    def check(name, ok, detail=''):
        print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        await ctx.grant_permissions(['clipboard-read', 'clipboard-write'], origin='http://localhost:8765')
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        # A: usual
        msg, det = await export(pg, '/tmp/det_a.mp4')
        print('   msg:', msg[-420:]); print('   details:', det)
        check('done message says where the time went', 'Time went on:' in msg and 'frames a second' in msg)
        check('done message gives the bitrate that came out', re.search(r'Video \d+ Mbps \(aimed at \d+\)', msg) is not None)
        check('Copy details copies one line with the numbers', bool(det) and 'ms total=' in det and 'upload=' in det and 'copyOff=' in det and '\n' not in det)
        m = re.search(r'actual ([\d.]+) Mbps', det or '')
        br, nf = vbitrate('/tmp/det_a.mp4')
        check('measured bitrate matches the file', m is not None and abs(float(m.group(1)) * 1e6 - br) / br < 0.05, f'details {m.group(1) if m else "?"} Mbps, file {br / 1e6:.2f} Mbps')
        check('details name route A and usual rate', 'test route A rate usual' in det and ' yuv' in det, det[:0])
        ms = dict(re.findall(r'(\w+)=(\d+)', det.split('ms ', 1)[1]))
        busy = sum(int(ms[k]) for k in ['upload', 'render', 'copyOff', 'wrap', 'mux', 'analysis', 'focus', 'soundPrep'])
        check('timed work fits inside the total', 0 < busy <= int(ms['total']), f'{busy} of {ms["total"]} ms')
        # B + strict via the Speed test switches
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        await pg.click('#speedTest summary'); await pg.click('#routeGroup .pill-btn[data-route="canvas"]'); await pg.click('#rateGroup .pill-btn[data-rate="constant"]')
        st = await pg.evaluate('[localStorage.getItem("macrocut.out"), localStorage.getItem("macrocut.rate")]')
        check('Speed test switches are kept', st == ['canvas', 'constant'], str(st))
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
        msg, det = await export(pg, '/tmp/det_b.mp4')
        print('   details B:', det)
        check('route B used and named', bool(det) and ' canvas' in det and 'test route canvas' in det)
        check('strict asked for: details say which rate control ran', bool(det) and re.search(r'rate (constant|variable) target', det) is not None and 'rate constant' in det.split('| test route')[1][:40])
        _, nb = vbitrate('/tmp/det_b.mp4')
        check('route B: every frame there', nb == nf, f'{nb} vs {nf}')
        # back to usual: switches open again on A / usual
        await pg.click('#btnExport'); await pg.wait_for_timeout(300)
        await pg.click('#routeGroup .pill-btn[data-route=""]'); await pg.click('#rateGroup .pill-btn[data-rate=""]')
        st = await pg.evaluate('[localStorage.getItem("macrocut.out"), localStorage.getItem("macrocut.rate")]')
        check('switching back clears them', st == [None, None], str(st))
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
