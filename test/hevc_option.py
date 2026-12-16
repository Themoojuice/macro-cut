"""HEVC option: shown only for the YouTube sizes and only where the phone has a hardware HEVC encoder; remembered;
an HEVC export that fails at the start comes out as H.264 with a note, not as an error. The sandbox has no HEVC
encoder, so one is faked: isConfigSupported says yes for hvc1 in hardware, and the encoder errors on its first frame.
Usage: hevc_option.py clip1080.mp4"""
import asyncio, json, os, subprocess, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
CLIP = sys.argv[1]
S = 'window.__macrocut.state'
FAKE = '''(() => {
  const E = window.VideoEncoder, isOk = E.isConfigSupported.bind(E);
  window.__hevcConfigured = 0;
  window.VideoEncoder = class extends E {
    constructor(init) { super(init); this.__init = init; }
    configure(cfg) { if (String(cfg.codec).startsWith('hvc')) { this.__hevc = true; window.__hevcConfigured++; return; } return super.configure(cfg); }
    encode(f, o) { if (this.__hevc) { f.close(); setTimeout(() => this.__init.error(new DOMException('HEVC encoder failed (simulated)', 'EncodingError')), 0); return; } return super.encode(f, o); }
    get state() { return this.__hevc ? 'configured' : super.state; }
    get encodeQueueSize() { return this.__hevc ? 0 : super.encodeQueueSize; }
    async flush() { if (this.__hevc) return; return super.flush(); }
    close() { if (this.__hevc) return; return super.close(); }
  };
  window.VideoEncoder.isConfigSupported = async cfg => String(cfg.codec).startsWith('hvc') && cfg.hardwareAcceleration === 'prefer-hardware' ? { supported: true, config: cfg } : isOk(cfg);
})();'''

async def main():
    fails = []
    def check(name, ok, extra=''):
        print(('PASS ' if ok else 'FAIL ') + name + (f': {extra}' if extra else ''))
        if not ok: fails.append(name)
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, accept_downloads=True)
        await ctx.add_init_script(FAKE)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        await pg.set_input_files('#fileInput', CLIP)
        await pg.wait_for_function(f'{S}.clip && !document.getElementById("btnPlay").disabled', timeout=60000)
        await pg.click('#btnExport'); await pg.wait_for_timeout(600)
        res = await pg.evaluate('[...document.querySelectorAll("#resGroup .pill-btn")].map(b => b.dataset.res)')
        await pg.click('#resGroup .pill-btn[data-res="source"]'); await pg.wait_for_timeout(400)
        check('HEVC offered for the full (YouTube) size where the phone has it', await pg.is_visible('#hevcRow'))
        check('off by default (H.264 plays everywhere)', not await pg.is_checked('#expHevc'))
        other = [r for r in res if r not in ('source', '1440')]
        if other:
            await pg.click(f'#resGroup .pill-btn[data-res="{other[0]}"]'); await pg.wait_for_timeout(400)
            check(f'not offered for {other[0]} (Reddit / messages)', not await pg.is_visible('#hevcRow'))
            await pg.click('#resGroup .pill-btn[data-res="source"]'); await pg.wait_for_timeout(400)
        await pg.check('#expHevc'); await pg.wait_for_timeout(300)
        check('switching it on is remembered', await pg.evaluate(f'{S}.exp.hevc === true') and 'hevc' in (await pg.evaluate('localStorage.getItem("macrocut.v5") || JSON.stringify(Object.keys(localStorage))')).lower())
        async with pg.expect_download(timeout=900000) as dl:
            await pg.click('#btnExportGo')
        d = await dl.value; path = '/tmp/hevc_option_out.mp4'; await d.save_as(path)
        await pg.wait_for_timeout(800)
        msg = await pg.inner_text('#exportMsg')
        check('the encoder was asked for HEVC', await pg.evaluate('window.__hevcConfigured') >= 1)
        check('a failing HEVC export comes out as H.264, with a note', 'H.264' in msg and "HEVC didn't work" in msg, msg[:240])
        check('and HEVC is switched off for this Chrome (no retrying every export)', await pg.evaluate(f'{S}.exp.hevc === false && !!localStorage.getItem("macrocut.hevcBroken")'))
        await pg.click('#btnExportCancel'); await pg.wait_for_timeout(300); await pg.click('#btnExport'); await pg.wait_for_timeout(600)
        check('the option is no longer offered', not await pg.is_visible('#hevcRow'))
        v = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,nb_frames', '-of', 'json', path]))['streams'][0]
        check(f'the file is a whole H.264 video ({v})', v['codec_name'] == 'h264' and int(v.get('nb_frames', 0)) > 10)
        check('no page errors', not errs, str(errs[:2]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED')
asyncio.run(main())
