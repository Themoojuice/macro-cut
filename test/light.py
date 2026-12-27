"""Light tools, end to end in the browser: the shader and js/light.js agree; Clarity adds shape without halos; Glow
lights up a UV clip and doesn't fog a pale one; the Look tab starts with the lighting; Auto light (undo, black
background, per part); Even out brightness measured in the exported video; everything saved and reopened.
Usage: light.py jump.mp4 uv.mp4 outdir      (serve the repo at http://localhost:8765/app first)
jump.mp4: a few seconds in which the phone's exposure jumps; uv.mp4: a spider on black."""
import asyncio, os, sys, json, base64, subprocess
import numpy as np, cv2
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
JUMP, UV, OUT = sys.argv[1:4]; os.makedirs(OUT, exist_ok=True)
S = 'window.__macrocut.state'
HERE = os.path.dirname(os.path.abspath(__file__))
fails = []
def check(name, ok, extra=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  {extra}' if extra else '')); 
    if not ok: fails.append(name)

LAB = '''async (a) => {
  const { Renderer } = await import('/app/js/gpu.js'), { NEUTRAL, PRESETS, wbMatrix } = await import('/app/js/look.js'), Lt = await import('/app/js/light.js');
  const c = document.createElement('canvas'), R = new Renderer(c), gl = R.gl, out = {};
  const info = (w, h) => ({ texW: w, texH: h, dispW: w, dispH: h, rot: 0, hdr: 0 });
  const read = () => { const [w, h] = R.size, p = new Uint8Array(w * h * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, p); return p; };
  const pic = (w, h, f) => { const d = new ImageData(w, h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = f(x, y), i = 4 * (y * w + x); d.data[i] = v[0]; d.data[i + 1] = v[1]; d.data[i + 2] = v[2]; d.data[i + 3] = 255; } return d; };
  // 1. tone maths: 4096 colours, a few settings
  R.setSize(64, 64); let s = 1; const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const cols = Array.from({ length: 4096 }, () => { const m = rnd(); return [0, 1, 2].map(() => Math.round(255 * Math.min(1, m * (0.6 + 0.8 * rnd())))); });
  R.upload(await createImageBitmap(pic(64, 64, (x, y) => cols[y * 64 + x])), info(64, 64), false);
  const lab = (r, g, b) => { [r, g, b] = [r, g, b].map(v => Lt.toLin(v / 255)); const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), q = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b); return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * q; };
  let worst = 0, n = 0;
  for (const P of [{}, { exposure: 0.9 }, { exposure: -0.7, contrast: 0.2 }, { shadows: 0.6, blacks: -0.4 }, { highlights: 0.6, whites: 0.4, contrast: 0.1, saturation: 0.1, vibrance: 0.25 }]) {
    const L = { ...NEUTRAL, ...P }; R.render([1, 0, 0, 0], L, {}); const p = read(), o = [0, 0];
    for (let k = 0; k < 4096; k++) {
      const [r, g, b] = cols[k].map(v => Lt.toLin(v / 255)); Lt.tone(r, g, b, L, 2 ** L.exposure, o);
      const i = 4 * ((63 - (k >> 6)) * 64 + (k & 63)); if (o[1] > 0.98 || o[0] < 0.12 || Math.min(p[i], p[i + 1], p[i + 2]) < 2) continue;   // clipped or nearly black: 8 bits can't say
      worst = Math.max(worst, Math.abs(lab(p[i], p[i + 1], p[i + 2]) - o[0])); n++;
    }
  }
  out.tone = [worst, n];
  // 2. clarity: a textured dark disc on a pale ground. Shape inside, halo outside; the same at two sizes
  const disc = (w, h, on, off) => pic(w, h, (x, y) => { const u = h / 1080, r = Math.hypot(x - w / 2, y - h / 2) / u, a = Math.min(1, Math.max(0, 250 - r)); const v = a * (on + 18 * Math.sin(x / u / 38) * Math.cos(y / u / 45)) + (1 - a) * off; return [v, v, v]; });
  const clar = async (w, h, on, off, L) => {
    R.setSize(w, h); R.upload(await createImageBitmap(disc(w, h, on, off)), info(w, h), false);
    const get = l => { R.render([1, 0, 0, 0], { ...NEUTRAL, ...l }, {}); return read(); }, A = get({}), B = get(L), u = h / 1080;
    let ia = [], ib = [], ha = 0, hn = 0;
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) { const r = Math.hypot(x - w / 2, y - h / 2) / u, i = 4 * (y * w + x); if (r < 190) { ia.push(A[i]); ib.push(B[i]); } else if (r > 253 && r < 263) { ha += B[i] - A[i]; hn++; } }
    const sd = v => { const m = v.reduce((x, y) => x + y) / v.length; return Math.sqrt(v.reduce((x, y) => x + (y - m) ** 2, 0) / v.length); };
    return { gain: sd(ib) / sd(ia), halo: ha / hn, changed: A.some((v, i) => Math.abs(v - B[i]) > 1) };
  };
  out.clar = await clar(1280, 720, 60, 200, { clarity: 1 }); out.clarHD = await clar(1920, 1080, 60, 200, { clarity: 1 }); out.clarNeg = await clar(1280, 720, 60, 200, { clarity: -1 }); out.clar0 = await clar(1280, 720, 60, 200, { clarity: 0 });
  // 3. glow: a green blob on black, and on a pale ground
  const glow = async (off, g) => {
    R.setSize(1280, 720); R.upload(await createImageBitmap(pic(1280, 720, (x, y) => Math.hypot(x - 640, y - 360) < 110 ? [90, 235, 150] : off)), info(1280, 720), false);
    const get = l => { R.render([1, 0, 0, 0], { ...NEUTRAL, ...l }, {}); return read(); }, A = get({}), B = get({ glow: g }), at = (p, x) => [0, 1, 2].map(c => p[4 * (360 * 1280 + 640 + x) + c]);
    return { near: [at(A, 122), at(B, 122)], far: [at(A, 420), at(B, 420)] };
  };
  out.glowBlack = await glow([0, 0, 0], 1); out.glowPale = await glow([190, 225, 170], 1);
  // 4. nothing asked for: the picture is exactly what it was
  out.err = gl.getError(); out.f16 = R.f16; R.dispose(); return out;
}'''

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, accept_downloads=True)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload(); await pg.wait_for_timeout(500)
        r = await pg.evaluate(f'({LAB})()')
        check('tone maths matches the shader', r['tone'][0] < 0.012 and r['tone'][1] > 8000, f"worst {r['tone'][0]:.4f} over {r['tone'][1]}")
        c, hd = r['clar'], r['clarHD']
        check('Clarity +100: shape inside the subject', c['gain'] > 1.15, f"x{c['gain']:.2f}")
        check('Clarity +100: hardly a halo (ordinary clarity: ~30 levels)', abs(c['halo']) < 8, f"{c['halo']:.1f} levels")
        check('Clarity: preview size = export size', abs(c['gain'] - hd['gain']) < 0.05 and abs(c['halo'] - hd['halo']) < 1.5, f"x{hd['gain']:.2f}, {hd['halo']:.1f}")
        check('Clarity −100: softer', r['clarNeg']['gain'] < 0.95, f"x{r['clarNeg']['gain']:.2f}"); check('Clarity 0: untouched', not r['clar0']['changed'])
        gb, gp = r['glowBlack'], r['glowPale']
        check('Glow on black: green light around the blob', gb['near'][1][1] > gb['near'][0][1] + 40 and gb['near'][1][1] > gb['near'][1][0] + 15, str(gb['near'][1]))
        check('Glow on black: far away stays black', max(gb['far'][1]) <= 3, str(gb['far'][1]))
        check('Glow on a pale ground: no fog', max(abs(x - y) for x, y in zip(*gp['far'])) <= 4, str(gp['far']))
        check('no GPU errors', r['err'] == 0, f"half-float {r['f16']}")

        async def open_clip(f):
            await pg.set_input_files('#fileInput', f); await pg.wait_for_function(f'{S}.clip && {S}.previewInfo', timeout=60000); await pg.wait_for_timeout(1200)
        await open_clip(JUMP)
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.wait_for_timeout(500)
        secs = await pg.evaluate('[...document.querySelectorAll("#lookSliders .look-sec")].map(x => x.dataset.sec)')
        check('Light is the first section, White balance next', secs[:2] == ['light', 'wb'], str(secs))
        box = await pg.evaluate('''(() => { const t = document.getElementById('tab-look').getBoundingClientRect(), v = id => document.getElementById(id).getBoundingClientRect(); return { spider: v('btnSpider').top - t.top, auto: v('btnAutoLight').top - t.top, exp: document.querySelector('.look-row[data-key=exposure]').getBoundingClientRect().top - t.top, stripes: v('stripesBox').top - v('lookSliders').bottom }; })()''')
        check('Light the spider, Auto light and Exposure at the top of the tab, stripes below the sliders', box['spider'] < 150 and box['spider'] < box['auto'] < 200 and box['exp'] < 260 and box['stripes'] >= 0, json.dumps(box))
        await pg.screenshot(path=f'{OUT}/1_look_top.png')
        look = lambda: pg.evaluate(f'JSON.parse(JSON.stringify({S}.look))')
        async def auto():
            await pg.click('#btnAutoLight'); await pg.wait_for_function("!document.getElementById('btnAutoLight').disabled", timeout=120000); await pg.wait_for_timeout(700)
        await auto(); L1 = await look()
        check('Auto light sets light sliders only', L1['preset'] == 'natural' and L1['adj'] and set(L1['adj']) <= {'exposure', 'contrast', 'shadows', 'highlights', 'whites', 'blacks'}, json.dumps(L1['adj']))
        check('…and says what it did', 'Auto light' in await pg.inner_text('#toast'), await pg.inner_text('#toast'))
        await auto(); check('Auto light again: the same answer', await look() == L1)
        await pg.click('#btnUndo'); await pg.wait_for_timeout(700); check('one undo takes it off', not (await look())['adj'])
        await pg.click('#btnRedo'); await pg.wait_for_timeout(700)
        await pg.evaluate('''for (const [k, v] of [['clarity', 40], ['glow', 30]]) { const i = document.querySelector(`.look-row[data-key=${k}] input`); i.value = v; i.dispatchEvent(new Event('input')); }''')
        L2 = await look(); check('Clarity and Glow sliders', L2['adj'].get('clarity') == 0.4 and L2['adj'].get('glow') == 0.3)
        # even out brightness: measure, preview, export with and without
        await pg.evaluate("document.getElementById('evenBox').scrollIntoView({block: 'center'})"); await pg.click('#evenOn')
        await pg.wait_for_function(f'{S}.analysis && {S}.analysis.ev && !{S}.analysing', timeout=900000); await pg.wait_for_timeout(1500)
        info = await pg.inner_text('#evenInfo'); check('Even out brightness: measured and on', await pg.is_checked('#evenOn') and 'Evened out' in info, info)
        await pg.screenshot(path=f'{OUT}/2_even.png')
        async def export(name):
            await pg.click('#btnExport'); await pg.wait_for_timeout(500); summ = await pg.inner_text('#exportSummary')
            async with pg.expect_download(timeout=3600000) as dl: await pg.click('#btnExportGo')
            await (await dl.value).save_as(f'{OUT}/{name}'); await pg.wait_for_timeout(500)
            await pg.evaluate("document.getElementById('exportSheet').classList.remove('open')"); await pg.wait_for_timeout(400); return summ
        s_on = await export('even_on.mp4'); check('export summary says so', 'brightness evened out' in s_on, s_on)
        await pg.click('#evenOn'); await pg.wait_for_timeout(600); s_off = await export('even_off.mp4'); check('…and not when it\'s off', 'evened' not in s_off)
        sw = lambda f: json.loads(subprocess.check_output(['node', f'{HERE}/swing.mjs', f'{OUT}/{f}']))
        on, off = sw('even_on.mp4'), sw('even_off.mp4')
        check('exported video: at least 75% of the brightness change gone', on['range'] < 0.25 * off['range'], f"{off['range']:.2f} → {on['range']:.2f} stops")
        await pg.click('#evenOn'); await pg.wait_for_timeout(1800)
        # saved and reopened
        await pg.reload(); await pg.wait_for_timeout(700); await open_clip(JUMP)
        back = await pg.evaluate(f'({{ even: {S}.even, look: {S}.look.adj, ev: !!({S}.analysis && {S}.analysis.ev), box: document.getElementById("evenOn").checked }})')
        check('reopened: all back', back['even']['on'] and back['box'] and back['ev'] and back['look'].get('clarity') == 0.4 and back['look'].get('glow') == 0.3, json.dumps(back))
        # per part
        await pg.evaluate('window.__macrocut.seek(3.5)'); await pg.wait_for_timeout(400); await pg.click('.dock-item[data-tab="tab-trim"]'); await pg.click('#btnSplit'); await pg.wait_for_timeout(500)
        await pg.click('.dock-item[data-tab="tab-look"]'); await pg.wait_for_timeout(300); base = await look(); await auto()
        parts = await pg.evaluate(f'{S}.segments.map(x => !!x.look)'); check('one part being edited: only that part changes', sum(parts) == 1 and await look() == base, str(parts))
        # a spider on black
        await open_clip(UV); await pg.click('.dock-item[data-tab="tab-look"]'); await pg.click('#lookPresets .pill-btn[data-preset="uv"]'); await pg.wait_for_timeout(400); await auto(); t = await pg.inner_text('#toast'); L = await look()
        check('UV clip: judged on the spider, Blacks left alone', 'blacks' not in L['adj'] and ('not the black' in t or 'well lit' in t), t)
        await pg.evaluate("document.getElementById('evenBox').scrollIntoView({block: 'center'})"); await pg.click('#evenOn')
        await pg.wait_for_function(f'{S}.analysis && {S}.analysis.ev && !{S}.analysing', timeout=900000); await pg.wait_for_timeout(1200)
        check('UV clip: evening out refused, with the reason', not await pg.is_checked('#evenOn') and 'black background' in await pg.inner_text('#evenInfo') and not await pg.evaluate(f'{S}.even.on'))
        check('no page errors', not errs, str(errs[:3]))
        await b.close()
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
asyncio.run(main())
