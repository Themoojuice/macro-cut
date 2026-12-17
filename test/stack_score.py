"""The stacking game: stack the middle moment of each test/make_stack.py variant and check each measure answers to its
own cause (and the cards and leaderboard work).
  good     a lean through the whole spider, steady         → the best total
  shallow  focus hardly moves                              → In focus and Stack boost drop
  shaky    big hand jitter                                 → Steady hands drops
  moving   legs waving while the frames are taken          → Clean merge (or In focus) drops, Steady hands doesn't
  bright   2.6× overexposed                                → Exposure drops
  noisy    heavy grain                                     → Crispness doesn't rise (grain isn't detail)
Usage: stack_score.py folder_with_variants [screenshot dir]"""
import asyncio, json, os, sys
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers')
from playwright.async_api import async_playwright
D = sys.argv[1]; SHOTS = sys.argv[2] if len(sys.argv) > 2 else None
VARS = os.environ.get('STACK_VARS', 'good,shallow,shaky,moving,bright,noisy').split(',')
S = 'window.__macrocut.state'

async def main():
    fails = []
    def check(name, ok):
        print(('PASS ' if ok else 'FAIL ') + name, flush=True)
        if not ok: fails.append(name)
    res = {}
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        ctx = await b.new_context(viewport={'width': 412, 'height': 915}, has_touch=True, device_scale_factor=2)
        pg = await ctx.new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto('http://localhost:8765/app/index.html'); await pg.evaluate('localStorage.clear(); indexedDB.deleteDatabase("macrocut")'); await pg.reload()
        for k, v in enumerate(VARS):
            meta = json.load(open(f'{D}/{v}.json'))
            await pg.set_input_files('#fileInput', f'{D}/{v}.mp4')
            await pg.wait_for_function(f'{S}.clip && {S}.clip.name === "{v}.mp4"', timeout=60000); await pg.wait_for_timeout(800)
            t = meta['centre'] / meta['fps']
            await pg.evaluate(f'window.__macrocut.seek({t} + 0.001)'); await pg.wait_for_timeout(600)
            await pg.evaluate(f'{S}.lastStackScore = null')
            await pg.click('#btnStill'); await pg.wait_for_timeout(300)
            await pg.click('#btnStackHere')
            await pg.wait_for_function(f'{S}.lastStackScore', timeout=600000)
            await pg.wait_for_selector('#scoreOverlay.open .score-card', timeout=30000)
            sc = await pg.evaluate(f'JSON.parse(JSON.stringify({S}.lastStackScore))')
            res[v] = sc
            r = sc['raw']
            print(f'  {v:8s} total {sc["total"]:4d} {sc["grade"]}  ' + ' '.join(f'{x}={sc["parts"][x]}' for x in sc['parts']) +
                  f'  | cover {r["coverage"]:.2f} boost {r["boost"]:.2f} blur {r["blurPx"]:.2f}px mis {r["mismatch"]:.3f} jit {r["jitter"]:.2f} blown {r["blown"]:.3f} crushed {r["crushed"]:.3f} mid {r["midY"]:.2f} lined {r["lined"]}/{r["offered"]}', flush=True)
            if k == 0:
                await pg.wait_for_timeout(1800)
                if SHOTS: await pg.screenshot(path=f'{SHOTS}/score_1_card.png')
                check('score card counts up to the total', int(await pg.text_content('.sc-num')) == sc['total'])
                check('six measures listed', await pg.evaluate('document.querySelectorAll(".sc-part").length') == 6)
            await pg.click('#scNext'); await pg.wait_for_selector('.score-card.rank', timeout=10000); await pg.wait_for_timeout(500)
            rk = await pg.text_content('.rk-big')
            check(f'{v}: ranking card shows #n of {k + 1} ({rk.strip()})', f'of {k + 1}' in rk)
            if SHOTS and k == len(VARS) - 1: await pg.screenshot(path=f'{SHOTS}/score_2_rank.png')
            await pg.click('#rkDone'); await pg.wait_for_timeout(300)
            badge = await pg.text_content('.shot .shot-score')
            check(f'{v}: stacked shot card shows its score ({badge})', str(sc['total']) in badge)
            await pg.click('#btnShotsClose'); await pg.wait_for_timeout(300)
        # leaderboard: all stacks, best first
        await pg.click('#btnStill'); await pg.wait_for_timeout(400)
        check('leaderboard button counts the stacks', f'({len(VARS)})' in await pg.text_content('#btnBoard'))
        await pg.click('#btnBoard'); await pg.wait_for_selector('.lb-all', timeout=10000); await pg.wait_for_timeout(400)
        totals = await pg.evaluate('[...document.querySelectorAll(".lb-all .lb-score")].map(e => parseInt(e.textContent))')
        check(f'leaderboard has every stack, best first ({totals})', len(totals) == len(VARS) and totals == sorted(totals, reverse=True))
        if SHOTS: await pg.screenshot(path=f'{SHOTS}/score_3_board.png')
        # remove one (tap twice to confirm)
        await pg.click('.lb-all .lb-row:last-child .lb-del'); await pg.click('.lb-all .lb-row:last-child .lb-del'); await pg.wait_for_timeout(400)
        check('removing an entry works', await pg.evaluate('document.querySelectorAll(".lb-all .lb-row").length') == len(VARS) - 1)
        await pg.click('#lbDone')
        # stacking the same moment again replaces its entry (one per moment)
        await pg.click('#btnStackHere'); await pg.evaluate(f'{S}.lastStackScore = null')
        await pg.wait_for_function(f'{S}.lastStackScore', timeout=600000); await pg.wait_for_selector('#scoreOverlay.open', timeout=30000)
        await pg.click('#scNext'); await pg.wait_for_selector('.score-card.rank'); await pg.wait_for_timeout(300)
        n = await pg.evaluate('import("./js/store.js").then(m => m.loadStackEntries()).then(a => a.length)')
        check(f'restacking a moment replaces it ({n} entries)', n == len(VARS) - 1)
        check(f'no page errors ({errs[:2]})', not errs)
        await b.close()
    # each measure answers to its own cause
    P = lambda v, m: res[v]['parts'][m]
    if len(VARS) < 6: print('(only some variants: cause checks skipped)'); print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}'); sys.exit(1 if fails else 0)
    check(f'good beats every other variant on total', all(res['good']['total'] > res[v]['total'] for v in VARS if v not in ('good', 'noisy')))
    check(f'shallow: In focus lower ({P("shallow", "focus")} < {P("good", "focus")})', P('shallow', 'focus') < P('good', 'focus') - 30)
    check(f'shallow: Stack boost lower ({P("shallow", "boost")} < {P("good", "boost")})', P('shallow', 'boost') < P('good', 'boost') - 20)
    check(f'shaky: Steady hands lower ({P("shaky", "steady")} < {P("good", "steady")})', P('shaky', 'steady') < P('good', 'steady') - 25)
    check(f'shaky: In focus about the same ({P("shaky", "focus")} vs {P("good", "focus")})', abs(P('shaky', 'focus') - P('good', 'focus')) < 45)
    # the stacker refuses parts that moved, so waving legs cost a little focus but leave no ghosts
    check(f'moving: no ghosts ({P("moving", "clean")}), a little less in focus ({P("moving", "focus")} < {P("good", "focus")})', P('moving', 'clean') >= 110 and P('moving', 'focus') < P('good', 'focus') and res['moving']['total'] > res['good']['total'] - 80)
    check(f'bright: Exposure lower ({P("bright", "light")} < {P("good", "light")})', P('bright', 'light') < P('good', 'light') - 30)
    check(f'good: Exposure high ({P("good", "light")})', P('good', 'light') >= 100)
    check(f'noisy: Crispness not raised by grain ({P("noisy", "crisp")} ≤ {P("good", "crisp")})', P('noisy', 'crisp') <= P('good', 'crisp') + 5)
    check(f'noisy: grain isn\'t a ghost ({P("noisy", "clean")})', P('noisy', 'clean') >= 100)
    check(f'noisy: total below good ({res["noisy"]["total"]} < {res["good"]["total"]})', res['noisy']['total'] < res['good']['total'])
    json.dump(res, open('/tmp/stack_score_result.json', 'w'), indent=1)
    print('ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
    sys.exit(1 if fails else 0)

asyncio.run(main())
