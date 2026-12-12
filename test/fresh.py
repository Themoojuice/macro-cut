"""After an update, a reload runs the new files, every one of them, even inside the 10 minutes GitHub Pages lets
browsers reuse files without asking. Serves the app the way GitHub Pages does (Cache-Control: max-age=600 +
Last-Modified), opens it, changes js/engine.js on the server, reloads: the page must ask the server for engine.js
again and get the new copy (not an old engine.js next to a new app.js). Then offline: it still opens.
usage: python3 test/fresh.py"""
import asyncio, os, shutil, sys, tempfile, threading, http.server, functools
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
hits = []

class Pages(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'max-age=600')
        super().end_headers()
    def log_message(self, fmt, *a):
        hits.append(self.path.split('?')[0])

async def main():
    site = tempfile.mkdtemp()
    for d in ['js', 'css', 'vendor']: shutil.copytree(os.path.join(ROOT, d), os.path.join(site, d))
    for f in ['index.html', 'sw.js', 'manifest.json']: shutil.copy(os.path.join(ROOT, f), site)
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Pages, directory=site))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{srv.server_address[1]}/'
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(); pg = await ctx.new_page()
        await pg.goto(url)
        await pg.wait_for_function('navigator.serviceWorker && navigator.serviceWorker.controller', timeout=20000)
        await pg.reload(); await pg.wait_for_load_state('load')   # now everything goes through the service worker
        await asyncio.sleep(1)
        with open(os.path.join(site, 'js', 'engine.js'), 'a') as f: f.write('\nexport const FRESH_MARK = 1;\n')
        os.utime(os.path.join(site, 'js', 'engine.js'), None)
        n0 = hits.count('/js/engine.js')
        await pg.reload(); await pg.wait_for_load_state('load'); await asyncio.sleep(1)
        asked = hits.count('/js/engine.js') - n0
        got = await pg.evaluate("import('./js/engine.js').then(m => m.FRESH_MARK === 1).catch(e => String(e))")
        # still opens with no signal (in the field): everything from the service worker's copy
        await ctx.set_offline(True); await pg.reload(); await pg.wait_for_load_state('load'); await asyncio.sleep(1)
        offline = await pg.evaluate("import('./js/engine.js').then(m => typeof m.exportClip === 'function').catch(e => String(e))")
        await b.close()
    srv.shutdown()
    print(f'reload asked the server for engine.js {asked}x; page runs the new engine.js: {got}')
    assert asked >= 1, 'reload reused an old engine.js without asking the server'
    assert got is True, f'page did not get the new engine.js: {got}'
    assert offline is True, f'offline reload failed: {offline}'
    print('PASS fresh: a reload after an update runs the new files; still opens offline')

asyncio.run(main())
