"""Speed benchmark page (bench.html) runs on its own to the end: test clip made, every export and encoder run
reported with shares that add up to 100, results shown and copyable, no page errors. Small and fast here
(the sandbox has no video hardware; its speeds mean nothing).
usage: bench.py [app_url_base]"""
import asyncio, json, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:8765/app/'
ARGS = ['--use-gl=angle', '--use-angle=gles-egl', '--ignore-gpu-blocklist', '--enable-gpu']
fails = []
def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (': ' + detail if detail else ''), flush=True)
    if not ok: fails.append(name)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=ARGS)
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, permissions=['clipboard-read', 'clipboard-write'])
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(BASE + 'bench.html?w=640&h=360&secs=2&out=1.5')
        R = await pg.evaluate('window.__bench', )
        print('  status:', await pg.inner_text('#status'))
        print('  table:\n   ' + (await pg.inner_text('#out')).replace('\n', '\n   '))
        check('test clip made and opened', R['source']['frames'] == 120 and R['source']['MB'] > 0, str(R['source']))
        ids = [r['id'] for r in R['runs']]
        sets = ['A', 'N', 'B', 'H', 'Q', 'F', 'C']   # N look off, H route B + HEVC, C 1080p route B (O P G K L S R on request)
        check('fourteen exports, mirrored order', ids == sets + sets[::-1] and all('fps' in r for r in R['runs']), str([(r['id'], r.get('error')) for r in R['runs']]))
        check('exports are the shorter test length', all(r['frames'] == 90 for r in R['runs']), str([r['frames'] for r in R['runs']]))
        for r in R['runs']:
            check(f"{r['id']}{r['pass']}: buckets add up to the export time", abs(sum(r['ms'].values()) - r['totalMs']) <= len(r['ms']), f"{sum(r['ms'].values())} vs {r['totalMs']} ms")
        for r in R['summary']:
            check(f"{r['id']}: one line from both runs, shares add up to 100", len(r['fpsRuns']) == 2 and abs(sum(r['pct'].values()) - 100) < 1.5, f"{r['fps']} fps ({r['fpsRuns']}), {r['w']}x{r['h']}, route {r['route']}, size {r['size']}")
        by = {r['id']: r for r in R['summary']}
        rb = R.get('readback') or []
        print('   readback:', rb)
        check('read-back probe only on request now', rb == [])
        h = by.get('H') or {}
        check('H asked for HEVC: HEVC where the phone has it, else H.264 (sandbox: none)', str(h.get('codec', '')).startswith('hvc') or (R['caps'].get('hevc') != 'hw' and str(h.get('codec', '')).startswith('avc')), str(h.get('codec')))
        check('route B ran as B, A as A', by['B']['route'] == 'canvas' and by['A']['route'] == 'gpu' and 'canvasFrame' in by['B']['pct'] and 'readback' in by['A']['pct'])
        check('smaller presets are smaller', by['Q']['w'] < by['A']['w'] and by['F']['w'] < by['Q']['w'], f"{by['Q']['w']} {by['F']['w']}")
        check('warm-up ratio', R.get('warmup') is not None, str(R.get('warmup')))
        check('encoder runs reported', len(R['encoders']) >= 2 and all('fps' in e or 'error' in e for e in R['encoders']), str(R['encoders']))
        await pg.click('#copy'); copied = json.loads(await pg.evaluate('navigator.clipboard.readText()'))
        check('results copy as JSON', copied.get('bench') == 'macrocut-bench-1')
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)

asyncio.run(main())
