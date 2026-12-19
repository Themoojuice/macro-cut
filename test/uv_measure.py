"""Measures a UV export against its source: frame rate and count (every frame once), how much of the flicker stripes
is left, and that the background stays black. Usage: uv_measure.py source.mp4 export.mp4 [speed]
Stripes are measured the same way on both: per sensor row, the trimmed mean of log(brightness now / before) over
lined-up frames (phase correlation), split into dark / middle / bright pixels, and the strength of the drifting wave
in that (2 s windows, spacing and drift fitted on the source)."""
import subprocess, sys, json, numpy as np, cv2
SRC, OUT = sys.argv[1], sys.argv[2]; SPEED = float(sys.argv[3]) if len(sys.argv) > 3 else 0.8
def probe(f):
    j = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,avg_frame_rate,nb_frames', '-of', 'json', f]))['streams'][0]
    n, d = map(int, j['avg_frame_rate'].split('/')); return j['width'], j['height'], n / d, int(j['nb_frames'])
def rows(f, W, H):
    dec = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', f, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout=subprocess.PIPE)
    prev = prevs = None; win = cv2.createHanningWindow((W // 2, H // 2), cv2.CV_32F); R = []; SH = []; black = []
    while True:
        b = dec.stdout.read(W * H)
        if len(b) < W * H: break
        g = np.frombuffer(b, np.uint8).reshape(H, W)
        black.append(np.median(np.concatenate([g[:8].ravel(), g[-8:].ravel(), g[:, :8].ravel(), g[:, -8:].ravel()])))
        sm = np.minimum(cv2.resize(g, (W // 2, H // 2), interpolation=cv2.INTER_AREA).astype(np.float32), 200)
        r = np.full((4, H), np.nan, np.float32)
        if prevs is not None:
            (dx, dy), _ = cv2.phaseCorrelate(prevs, sm, win); dx *= 2; dy *= 2
            pw = cv2.warpAffine(prev, np.float32([[1, 0, dx], [0, 1, dy]]), (W, H), flags=cv2.INTER_LINEAR, borderValue=0).astype(np.float32)
            a = g.astype(np.float32); m = (a > 30) & (pw > 30) & (a < 245) & (pw < 245); mx = np.maximum(a, pw)
            lr = np.log(a + 1) - np.log(pw + 1)
            for i, mm in enumerate([m, m & (mx < 70), m & (mx >= 70) & (mx < 140), m & (mx >= 140)]):
                t = lr.copy(); t[~mm] = np.nan; t[np.abs(t) > 0.15] = np.nan
                with np.errstate(all='ignore'): rr = np.nanmean(t, 1)
                rr[mm.sum(1) < (30 if i == 0 else 15)] = np.nan; r[i] = rr
            SH.append(dy)
        else: SH.append(0)
        R.append(r); prev = g; prevs = sm
    return np.array(R), np.array(SH), np.array(black)
def wave(R, SH, fy, ft, W=60):
    K, H = R.shape; y = np.arange(H); out = []
    for w0 in range(1, K - 20, W):
        A = np.zeros((4, 4)); v = np.zeros(4)
        for k in range(w0, min(w0 + W, K)):
            r = R[k]; ok = ~np.isnan(r)
            if ok.sum() < 30: continue
            t1 = fy * y + ft * k; t0 = fy * (y - SH[k]) + ft * (k - 1)
            X = np.stack([np.cos(2*np.pi*t1)-np.cos(2*np.pi*t0), np.sin(2*np.pi*t1)-np.sin(2*np.pi*t0), np.cos(4*np.pi*t1)-np.cos(4*np.pi*t0), np.sin(4*np.pi*t1)-np.sin(4*np.pi*t0)], 1)[ok]
            rr = r[ok]; X = X - X.mean(0); rr = rr - rr.mean(); A += X.T @ X; v += X.T @ rr
        bb = np.linalg.solve(A + 1e-9 * np.eye(4), v); out.append(np.hypot(bb[0], bb[1]))
    return float(np.mean(out))
sw, sh, sf, sn = probe(SRC); ow, oh, of, on = probe(OUT)
print(f'source {sw}x{sh} {sf:.3f} fps {sn} frames; export {ow}x{oh} {of:.3f} fps {on} frames')
Rs, Ss, _ = rows(SRC, sw, sh); Ro, So, blk = rows(OUT, ow, oh)
# spacing and drift on the source (grid search, all pixels)
best = None
for F in np.arange(2.8, 3.8, 0.02):
    a = wave(Rs[:, 0], Ss, F / sh, 4.52 / sf, 90)
    if best is None or a > best[0]: best = (a, F)
fy = best[1] / sh
res = {'fps': of, 'frames': on, 'source_frames': sn, 'F': best[1]}
for i, nm in enumerate(['all', 'dark', 'mid', 'bright']):
    b = wave(Rs[:, i], Ss, fy, 4.52 / sf); a = wave(Ro[:, i], So, fy, 4.52 / of if abs(of - sf) < 0.5 else 4.52 * SPEED / of)
    res[nm] = (round(b, 4), round(a, 4), round(100 * (1 - a / b)))
res['edge_black_median'] = float(np.median(blk))
print(json.dumps(res))
