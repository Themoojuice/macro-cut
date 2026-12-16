"""Speed report and speed test settings (Priority 1 of the export-speed work).
- Every moment of an export lands in exactly one bucket: the report's shares add up to 100 and its milliseconds to
  the export's own total; the done message names the biggest shares in plain words.
- 📋 Copy speed report copies one line of JSON: what was made (size asked vs got), where the time went, what the
  phone's encoders could do instead (HEVC, strict size, AAC).
- Strict file size (constant bitrate) is the normal setting.
- Hidden speed test settings (hold the word "Export"): frames route B and loose file size are used by the next export
  and show in its report; while either is on the summary says so; back to A + strict hides that note.
- A failed export still gets a report, with the error.
usage: speed_report.py clip.mp4 [app_url]"""
import asyncio, json, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:8765/app/index.html'
ARGS = ['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu']
S = 'window.__macrocut.state'
DONE = 'document.getElementById("btnSave").style.display !== "none" || /failed|lost|stopped/i.test(document.getElementById("exportMsg").textContent)'
fails = []
def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
    if not ok: fails.append(name)

async def open_app(b, init=None):
    ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True, permissions=['clipboard-read', 'clipboard-write'])
    if init: await ctx.add_init_script(init)
    pg = await ctx.new_page(); errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    await pg.goto(URL); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
    await pg.set_input_files('#fileInput', CLIP)
    await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
    await pg.evaluate(f'{S}.segments = [{{start: 0.5, end: 4.5}}]')
    return pg, errs

async def export(pg):
    await pg.click('#btnExport'); await pg.wait_for_timeout(200)
    await pg.click('#btnExportGo')
    await pg.wait_for_function(DONE, timeout=1800000, polling=500)
    await pg.wait_for_selector('#btnDiag', state='visible', timeout=10000)
    msg = await pg.inner_text('#exportMsg')
    await pg.click('#btnDiag'); await pg.wait_for_timeout(1500)
    rep = json.loads(await pg.evaluate('navigator.clipboard.readText()'))
    await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300)
    return msg, rep

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=ARGS)
        pg, errs = await open_app(b)
        msg, r = await export(pg)
        print('  done message:', msg[-220:])
        print('  report:', json.dumps(r)[:900])
        check('report is the speed report', r.get('report') == 'macrocut-speed-1' and r.get('app', '').startswith('macrocut-'), str(r.get('app')))
        tot = sum(r['ms'].values()); pct = sum(r['pct'].values())
        check('shares add up to 100', abs(pct - 100) < 1.5, f'{pct:.1f}')
        check('milliseconds add up to the export time', r['fps'] > 0 and abs(r['out']['frames'] / r['fps'] * 1000 - tot) / tot < 0.02, f'{tot} ms, {r["out"]["frames"]} frames at {r["fps"]} fps')
        used = r['asked'].get('routeUsed')
        check('the frame hand-over is timed for the route used', ('readback' in r['ms'] and 'wrap' in r['ms'] if used == 'gpu' else 'canvasFrame' in r['ms']) and 'encode' in r['ms'] and 'upload' in r['ms'], f"{used}: " + ', '.join(r['pct']))
        check('file reads counted', r['side'].get('fileReads', 0) >= 1 and r['side'].get('fileReadMB', 0) > 0, str(r['side']))
        o = r['out']
        check('size asked vs got', o['targetMbps'] > 0 and o['mbps'] > 0 and o['MB'] > 0, f"{o['mbps']} of {o['targetMbps']} Mbps, {o['MB']} MB")
        race = r['asked'].get('race') or {}
        check('normal settings: route raced (A, B, A) and the winner used, strict size, sound copied', r['asked']['route'] == 'auto' and used in ('gpu', 'canvas') and o['route'] == used and race.get('route') == used and race.get('a', 0) > 0 and race.get('b', 0) > 0 and o['size'] == 'constant' and r['asked']['size'] == 'constant' and o['sound'] == 'copied', f"used {o['route']}, race {race}, {o['size']} {o['sound']}")
        picks = json.loads(await pg.evaluate('localStorage.getItem("macrocut.routePick") || "{}"'))
        check('the race result is remembered for this Chrome and size', len(picks) == 1 and list(picks.values())[0].get('route') == used and list(picks)[0].endswith('|hd'), str(picks))
        c = r['caps']
        check('encoder abilities checked', all(k in c for k in ('hevc', 'strictSize', 'aac', 'opus')), str(c))
        check('clip described', r['clip']['w'] == 1280 and r['clip']['mbps'] > 0, str(r['clip']))
        check('done message: biggest shares in plain words', 'Speed:' not in msg or 'time went on' in msg, msg[-160:])
        check('no speed test note normally', 'speed test settings on' not in (await pg.inner_text('#exportSummary')) if await pg.is_visible('#exportSummary') else True)

        # hidden settings: hold the title
        await pg.click('#btnExport'); await pg.wait_for_timeout(200)
        check('speed test settings hidden at first', not await pg.is_visible('#testSettings'))
        await pg.hover('#exportTitle'); await pg.mouse.down(); await pg.wait_for_timeout(900); await pg.mouse.up()
        check('holding "Export" shows them', await pg.is_visible('#testSettings'))
        await pg.click('#routeGroup .pill-btn[data-route="canvas"]'); await pg.click('#sizeGroup .pill-btn[data-size="variable"]')
        summ = await pg.inner_text('#exportSummary')
        check('summary says test settings are on', 'speed test settings on' in summ, summ)
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(200)
        msg, r2 = await export(pg)
        check('route B used and reported', r2['out']['route'] == 'canvas' and r2['asked']['route'] == 'canvas' and 'canvasFrame' in r2['ms'], str(r2['out']))
        check('loose size asked and reported', r2['asked']['size'] == 'variable' and r2['out']['size'] == 'variable', f"used {r2['out']['size']}")
        print(f"  route B: {r2['fps']} fps, {r2['out']['mbps']} of {r2['out']['targetMbps']} Mbps ({r2['out']['size']}); route A: {r['fps']} fps, {r['out']['mbps']} Mbps")
        # still on after a reload (stays set until changed back), shown even without holding
        await pg.reload(); await pg.wait_for_timeout(1500)
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.click('#btnExport'); await pg.wait_for_timeout(200)
        check('settings kept and visible while on', await pg.is_visible('#testSettings') and 'speed test settings on' in await pg.inner_text('#exportSummary'))
        await pg.click('#routeGroup .pill-btn[data-route="auto"]'); await pg.click('#sizeGroup .pill-btn[data-size="constant"]')
        summ = await pg.inner_text('#exportSummary')
        check('back to normal: note gone', 'speed test settings on' not in summ and await pg.evaluate('localStorage.getItem("macrocut.out") === null && localStorage.getItem("macrocut.brmode") === null'), summ)
        check('tapping Auto forgets the race, so the next export races again', await pg.evaluate('localStorage.getItem("macrocut.routePick") === null'))
        await pg.click('#btnExportCancel')
        check('no page errors', not errs, str(errs[:3]))

        # a failed export still gets a report with the error
        pg3, errs3 = await open_app(b, '''(() => { const E = window.VideoEncoder; let n = 0; window.VideoEncoder = class extends E {
          encode(f, o) { if (++n > 40) throw new Error('simulated encoder failure'); return super.encode(f, o); } }; window.VideoEncoder.isConfigSupported = E.isConfigSupported.bind(E); })();''')
        await pg3.click('#btnExport'); await pg3.wait_for_timeout(200); await pg3.click('#btnExportGo')
        await pg3.wait_for_function(DONE, timeout=1800000, polling=500)
        msg3 = await pg3.inner_text('#exportMsg')
        vis = await pg3.is_visible('#btnDiag')
        r3 = {}
        if vis:
            await pg3.click('#btnDiag'); await pg3.wait_for_timeout(1500)
            r3 = json.loads(await pg3.evaluate('navigator.clipboard.readText()'))
        check('failed export: report has the error', vis and 'simulated encoder failure' in r3.get('error', ''), msg3[:100] + ' | ' + str(r3.get('error')))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
    sys.exit(1 if fails else 0)

asyncio.run(main())
